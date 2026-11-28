"""
RAG (Retrieval-Augmented Generation) query engine.

Coordinates retrieval from vector database and generation with LLM.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from datetime import datetime, timezone
from typing import TYPE_CHECKING, List, Optional, Sequence
from pydantic import BaseModel

from backend.models.filters import MetadataFilters
from backend.models.trace import AgentExecutionTrace, ChunkTrace, LLMCallTrace, RetrievalTrace
from backend.services.embeddings import EmbeddingService
from backend.services.llm import LLMService
from backend.services.lexical_rerank import fuse_lexical
from backend.services.embedding_mmr_rerank import rerank_embedding_mmr
from backend.services.near_dup_filter import drop_near_duplicates
from backend.services.query_translation import translate_question
from backend.services.rerank import RerankOutcome, current_rerank_request, effective_pool_size, rerank_pool
from backend.services.query_decomposition import (
    build_decomposition_prompt,
    fuse_ranked_lists,
    parse_sub_queries,
)
from backend.db.vector_store import VectorStore
from backend.config.presets import RerankConfig
from backend.config.settings import Settings

if TYPE_CHECKING:
    from backend.services.trace_collector import TraceCollector

logger = logging.getLogger(__name__)


# Some models occasionally hallucinate raw tool/function-call pseudocode as
# their entire answer (e.g. `tool.call('getResearchTrends', ...)`), even
# though no `tools` parameter is ever sent in the completion request — an
# artifact of heavy agentic fine-tuning bleeding into plain-completion mode,
# more likely on questions that sound like they want structured/classified
# output. Detected below so query() can retry once rather than silently
# showing the user pseudocode instead of an answer.
_TOOL_CALL_LEAK_PATTERN = re.compile(
    r"\b\w+\.call\(|\bfunction_call\s*\(|\btool_call\s*\(|<tool_call>|<function_call>",
    re.IGNORECASE,
)


def _looks_like_tool_call_leak(text: str) -> bool:
    """True if `text` looks like leaked tool/function-call pseudocode rather
    than a natural-language answer."""
    return bool(_TOOL_CALL_LEAK_PATTERN.search(text))


# A reasoning-capable model can leak its raw step-by-step deliberation into
# the final answer instead of a clean conclusion — not as a separate
# <think> block (which would be easy to strip), just as ordinary prose/HTML
# that backtracks on itself mid-answer. Observed live: qwen3.5-397b-a17b
# produced a ~2090-word answer (vs. 50-430 words for every other answer in
# the same eval run) containing repeated "Wait," self-contradicting
# re-derivations and an explicit "Re-evaluating strictly based on..."
# restart partway through. Require multiple backtracking markers, not just
# one, so a legitimate single use of a trigger word in prose (e.g. a paper
# discussing patient "wait times") doesn't false-positive.
_REASONING_LEAK_PATTERN = re.compile(
    r"\bWait,|\bre-?evaluat(?:e|ing)\b|\blet(?:'s| us) (?:re-?check|reconsider|re-?evaluate)\b"
    r"|\bhold on\b|\bon second thought\b|\bactually,? (?:wait|no)\b",
    re.IGNORECASE,
)
_REASONING_LEAK_MIN_MATCHES = 2


def _looks_like_leaked_reasoning(text: str) -> bool:
    """True if `text` contains repeated backtracking/self-correction language
    characteristic of a reasoning model's internal deliberation leaking into
    the final answer, rather than a clean conclusion."""
    return len(_REASONING_LEAK_PATTERN.findall(text)) >= _REASONING_LEAK_MIN_MATCHES


# Weaker models occasionally default to English even when explicitly
# instructed (see _build_generation_prompt's "Respond in the same language"
# line) to answer in the question's language. Observed live:
# qwen3-omni-30b-a3b-instruct answered 2 of 3 non-English gold questions
# (French, German) entirely in English despite otherwise-correct content,
# while every other model tested against the identical prompt matched the
# question's language 100% of the time — a model-specific instruction-
# following gap, not a missing instruction. This is deliberately a
# one-directional check (an English-looking answer to a clearly-non-English
# question) rather than general language identification: it's the only
# failure direction observed (models defaulting to English), and a full
# language identifier is unneeded machinery for that.
#
# Two different thresholds by design: _looks_like_non_english (checked
# against the QUESTION) is deliberately lenient — a short question like "Wie
# viel...?" only has a handful of words to find evidence in at all, and a
# false negative here just means a real mismatch goes undetected (same as
# today). _looks_like_english (checked against the ANSWER, which is
# typically a full paragraph) can afford a stricter floor, and must have
# one — a naive floor of 1 on the question side alone misfired on ordinary
# short English questions like "What is machine learning?" (only "is"
# matches), which would otherwise flag every answer to a terse English
# question as a false "wrong language" positive.
_NON_ENGLISH_LETTER_PATTERN = re.compile(r"[àâäçèéêëîïôöùûüÿñãõßÀ-ÿ¿¡]")
_NON_ENGLISH_STOPWORDS = frozenset(
    "und ist nicht der die das für von mit auch sind werden wie welche "
    "le la les est sont avec pour dans une que para ont qui "
    "los las una con son por".split()
)
_ENGLISH_STOPWORDS = frozenset(
    "the and is of to in that for a an with as this these those on by from "
    "at be are was were have has it its or not but which their".split()
)
_ENGLISH_STOPWORD_FLOOR = 4
# A density floor, not just an absolute count, matters here: observed live,
# a substantially non-English (German) answer that merely quotes a few
# English technical terms or source titles can still rack up 4-6 incidental
# stopword hits over a long enough answer (e.g. 6 hits / 217 words = 3%
# density) — nowhere near the ~30-43% density of an answer that's actually
# written in English throughout. Both floors must be cleared.
_ENGLISH_STOPWORD_DENSITY_FLOOR = 0.12
_NON_ENGLISH_STOPWORD_FLOOR = 2


def _looks_like_non_english(text: str) -> bool:
    """Lightweight, deliberately permissive signal that `text` is probably
    not English: a letter with a diacritic uncommon in English (or a
    Spanish-style inverted ¿/¡), or at least two recognizable German/
    French/Spanish function words."""
    if _NON_ENGLISH_LETTER_PATTERN.search(text):
        return True
    words = re.findall(r"[^\W\d_]+(?:[-'][^\W\d_]+)*", text.lower(), re.UNICODE)
    return sum(1 for w in words if w in _NON_ENGLISH_STOPWORDS) >= _NON_ENGLISH_STOPWORD_FLOOR


def _looks_like_english(text: str) -> bool:
    words = re.findall(r"[^\W\d_]+(?:[-'][^\W\d_]+)*", text.lower(), re.UNICODE)
    if not words:
        return False
    hits = sum(1 for w in words if w in _ENGLISH_STOPWORDS)
    return hits >= _ENGLISH_STOPWORD_FLOOR and hits / len(words) >= _ENGLISH_STOPWORD_DENSITY_FLOOR


def _looks_like_wrong_language_answer(question: str, answer: str) -> bool:
    """True if `question` reads as probably non-English but `answer` reads
    as clearly English prose anyway (see the notes on both helpers above)."""
    if not question or not _looks_like_non_english(question):
        return False
    return _looks_like_english(answer)


# Weaker models frequently comply with the CRITICAL CITATION RULE's *format*
# but skip citations altogether — observed live: 2 of 3 repeated attempts at
# the same question produced an answer with zero [SN] markers anywhere.
# Detected below so query() can ask for a revision rather than silently
# returning claims with no attributable source.
_SN_CITATION_PATTERN = re.compile(r"\[S\d+(?::\d+)?(?:,\s*S\d+(?::\d+)?)*\]")


def _missing_citations(text: str) -> bool:
    """True if `text` contains no [SN] citation markers at all."""
    return not _SN_CITATION_PATTERN.search(text)


def _extract_cited_source_numbers(text: str) -> set[int]:
    """Return the set of source numbers (the N in [SN]) actually cited in `text`."""
    cited: set[int] = set()
    for bracket in _SN_CITATION_PATTERN.findall(text):
        cited.update(int(n) for n in re.findall(r"S(\d+)", bracket))
    return cited


# Weaker models can comply with citation *format* while still citing only a
# single source, even when several genuinely distinct documents were
# retrieved — observed live: the same retrieved context (6 documents)
# produced answers citing anywhere from 1 to 3 of them across repeated
# attempts at temperature 0.7. Below this floor of available documents,
# citing just one is common and expected (there may only be one relevant
# source); at or above it, citing only one is worth a second look.
_LOW_DIVERSITY_AVAILABLE_FLOOR = 3


def _low_citation_diversity(
    answer: str, available_sources: int, floor: int = _LOW_DIVERSITY_AVAILABLE_FLOOR
) -> bool:
    """True if very few distinct sources were cited despite several being
    available in the context (possible under-use of relevant material)."""
    if available_sources < floor:
        return False
    return len(_extract_cited_source_numbers(answer)) <= 1


# Detects a different failure mode than _low_citation_diversity above: the
# answer DOES cite sources (so missing/low-diversity checks don't fire), but
# either the model itself says the context was insufficient, or it used very
# little of a small retrieved pool — both suggest the retrieved content
# itself didn't address the question, not just that the model under-cited
# material that genuinely was relevant. Observed live: a question about the
# relationship between two legal-theory concepts retrieved 6 documents, only
# one of which actually discussed the connection — the model correctly used
# mostly that one source, but the answer was thin because there was little
# else to say, not because the model was lazy.
# A language-dependent regex matching hedge phrases ("the context doesn't
# contain enough information...") was tried first and rejected: it requires
# ongoing manual maintenance per phrasing/language and missed its own
# primary motivating example (the system prompt's exact wording uses the
# contraction "doesn't", which the regex's "does not" alternative didn't
# match). Instead, the generation prompt (see _build_generation_prompt,
# added in a later task) instructs the model to emit this exact sentinel on
# its own line when it judges the context insufficient — an explicit,
# language-independent signal instead of free-text pattern matching. The
# citation-utilization check below is kept as an independent second signal
# that doesn't depend on the model following this instruction at all.
CONTEXT_INSUFFICIENT_MARKER = "###CONTEXT_INSUFFICIENT###"

# Observed live (qwen3-omni-30b-a3b-instruct, eval run 20261011T111753Z,
# Q09): the model reproduced the instructed sentinel imperfectly, emitting
# "###CONTEXT_INSUFFICIENT" with no trailing "###" — an exact-string match
# against CONTEXT_INSUFFICIENT_MARKER missed it, so it leaked verbatim into
# the user-facing answer instead of being stripped. Match the trailing hash
# sequence as optional (0-3 chars) so a near-miss reproduction is still
# recognized; the leading "###" is kept mandatory so this can't match
# unrelated prose that merely contains the word.
_CONTEXT_INSUFFICIENT_PATTERN = re.compile(r"###CONTEXT_INSUFFICIENT#{0,3}")


def _thin_context_coverage(
    answer: str, documents_grouped: int, low_diversity_floor: int = _LOW_DIVERSITY_AVAILABLE_FLOOR
) -> bool:
    """True if the answer suggests the retrieved context itself was too thin
    or off-topic, rather than the model merely under-citing relevant
    material: either the model explicitly flagged this via
    CONTEXT_INSUFFICIENT_MARKER (or a near-miss reproduction of it, see
    _CONTEXT_INSUFFICIENT_PATTERN), or citation utilization is low on a small
    retrieved pool (<= 2x the low-diversity floor — a large pool with few
    citations is a citation-behavior issue, not evidence the pool itself
    was thin, so that case is left to _low_citation_diversity instead)."""
    if _CONTEXT_INSUFFICIENT_PATTERN.search(answer):
        return True
    if documents_grouped == 0 or documents_grouped > low_diversity_floor * 2:
        return False
    cited = len(_extract_cited_source_numbers(answer))
    return cited < documents_grouped / 2


def _quality_issue_reinforcement(
    answer: str,
    available_sources: int = 0,
    low_diversity_floor: int = _LOW_DIVERSITY_AVAILABLE_FLOOR,
    question: str = "",
) -> Optional[str]:
    """Return a reinforcement instruction to retry generation with, if `answer`
    has a detectable quality issue — or None if it looks fine. Checked once
    per generation attempt; only the first detected issue is reported.

    available_sources: number of distinct documents available in the context,
    used only by the low-diversity check below.
    question: the original question, used only by the wrong-language check below."""
    if _looks_like_tool_call_leak(answer):
        return (
            "Your previous response incorrectly attempted to call a tool or function. "
            "You have no tools available — answer directly in plain prose using only "
            "the context above."
        )
    if _looks_like_leaked_reasoning(answer):
        return (
            "Your previous response showed visible step-by-step reasoning and "
            "backtracking (e.g. \"Wait,\" \"re-evaluating...\") instead of a clean "
            "final answer. Provide only your final conclusion in plain prose — do "
            "not show your work or reconsider earlier statements."
        )
    if _looks_like_wrong_language_answer(question, answer):
        return (
            "Your previous response was written in English, but the question above is "
            "not written in English. Respond entirely in the same language as the "
            "question instead."
        )
    if _missing_citations(answer):
        return (
            "Your previous response did not include any [SN] citations. Revise it to "
            "add an inline [SN] citation (see the CRITICAL CITATION RULE above) "
            "immediately after every factual claim, using the source labels from the "
            "context above."
        )
    if _low_citation_diversity(answer, available_sources, low_diversity_floor):
        return (
            "Your previous response cited only one source even though several distinct "
            "documents were retrieved. Check whether any of the other sources in the "
            "context above also contain information relevant to the question, and cite "
            "them where genuinely relevant — do not cite a source that is not actually "
            "relevant just to add variety."
        )
    return None


def _count_quality_issues(
    answer: str,
    documents_grouped: int,
    low_diversity_floor: int = _LOW_DIVERSITY_AVAILABLE_FLOOR,
    question: str = "",
) -> int:
    """Count detectable quality issues in `answer`, used to compare an
    original answer against an escalated-retrieval retry."""
    issues = 0
    if _looks_like_tool_call_leak(answer):
        issues += 1
    if _looks_like_leaked_reasoning(answer):
        issues += 1
    if _looks_like_wrong_language_answer(question, answer):
        issues += 1
    if _missing_citations(answer):
        issues += 1
    if _low_citation_diversity(answer, documents_grouped, low_diversity_floor):
        issues += 1
    if _thin_context_coverage(answer, documents_grouped, low_diversity_floor):
        issues += 1
    return issues


def _strip_insufficient_context_marker(answer: str) -> str:
    """Remove the CONTEXT_INSUFFICIENT_MARKER sentinel — or a near-miss
    reproduction of it, see _CONTEXT_INSUFFICIENT_PATTERN — (and any
    trailing whitespace left behind) from the user-facing answer; it's a
    detection signal for _thin_context_coverage, not something the user
    should see. The raw answer (marker included) is still what gets traced,
    so a future trace inspection can see whether the model actually
    emitted it."""
    return _CONTEXT_INSUFFICIENT_PATTERN.sub("", answer).rstrip()


# Observed live: a fixed top_k can be entirely saturated by chunks from a single
# dominant document (e.g. one paper with 100+ indexed chunks vs. a handful for
# everything else), starving the answer of other genuinely relevant sources even
# though they exist in the library. Vector search is cheap (unlike an LLM call),
# so when the raw search hits the top_k cap — not the corpus limit — and diversity
# still looks low, retry once at a larger top_k before generating.
_DIVERSITY_FLOOR = 3            # minimum distinct documents before escalating
_DIVERSITY_ESCALATION_FACTOR = 3
_DIVERSITY_ESCALATION_MAX_TOP_K = 30

# Caps how many chunks from a single document are included in the assembled
# context. Without this, an over-chunked document (especially after the
# escalation above) can flood the prompt with many near-duplicate passages
# while other included documents get only one or two — bounds prompt size and
# keeps the context readable, independent of document diversity itself.
_MAX_CHUNKS_PER_DOCUMENT = 4

# Raw candidate pool size fetched from the vector store before the
# per-document dedup+cap (_dedup_and_cap_chunks_per_document) is applied and
# before the top_k cutoff. Needed because a few documents each contributing
# several near-duplicate/high-scoring chunks can occupy most of a naive
# top_k window, crowding out a genuinely relevant but less-chunked document
# even when that window already contains >= diversity_floor distinct
# documents — the diversity escalation above only looks at DISTINCT document
# count in the window, not at per-document chunk concentration, so it never
# catches this case (see #87: a relevant document's best chunk ranked #39 by
# raw score — past even the escalated top_k=30 ceiling — because a handful
# of other documents' near-duplicate chunks saturated ranks 1-38).
_SEARCH_CANDIDATE_POOL_SIZE = 100


def _format_authors(authors: list[str]) -> str:
    if not authors:
        return ""
    last_names = [a.split(",")[0].strip() if "," in a else a.split()[-1] for a in authors]
    if len(last_names) == 1:
        return last_names[0]
    if len(last_names) == 2:
        return f"{last_names[0]} & {last_names[1]}"
    return f"{last_names[0]} et al."


def _normalize_for_dedup(text: str) -> str:
    """Normalize chunk text for duplicate detection: collapse whitespace and
    casefold, so near-identical chunks differing only by whitespace/case
    (e.g. the same passage re-extracted from two attachment_keys of one
    item) are recognized as duplicates."""
    return " ".join(text.split()).casefold()


def _dedup_chunks_by_text(results: list) -> list:
    """Drop exact-after-normalization text duplicates from ``results``,
    keeping the highest-scoring copy of each, regardless of which document
    (item_key) each copy belongs to. Observed live: the same page re-extracted
    from two attachment_keys of one Zotero item (or chunked twice during
    indexing) produces two SearchResults with identical text — and a Zotero
    library can separately hold two distinct items for the same underlying
    article (e.g. added twice, or imported from two sources), whose
    attachments then extract to identical chunk text under two different
    item_keys. Either way the duplicate wastes a context slot that could
    hold a genuinely different passage or document, so this intentionally
    compares across documents, not just within one."""
    best_by_text: dict[str, object] = {}
    for result in results:
        key = _normalize_for_dedup(result.chunk.text)
        existing = best_by_text.get(key)
        if existing is None or result.score > existing.score:
            best_by_text[key] = result
    return list(best_by_text.values())


_MMR_LAMBDA = 0.6  # weight on raw score vs. diversity when capping a document's chunks

_WORD_PATTERN = re.compile(r"[^\W\d_]+|\d+", re.UNICODE)


def _tokenize_for_similarity(text: str) -> set[str]:
    """Lowercased word/number tokens, used as a cheap text-similarity proxy
    (no chunk embeddings are available this late in the pipeline — see
    DocumentChunk.embedding, always None on search results)."""
    return set(_WORD_PATTERN.findall(text.lower()))


def _jaccard_similarity(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    union = len(a | b)
    return len(a & b) / union if union else 0.0


def _select_diverse_chunks(results: list, k: int) -> list:
    """Pick up to k of ``results`` (already deduped) via Maximal Marginal
    Relevance over token overlap, instead of plain top-k-by-score.

    A document's highest-scoring chunks are often several near-paraphrases
    of the same narrow sub-topic (e.g. three sentences all about a survey's
    response rate) — plain top-k-by-score then caps the document's context
    to that one cluster and drops a lower-scoring but topically distinct
    chunk that may be the only one carrying a different needed fact. MMR
    greedily keeps the top-scoring chunk first, then at each step prefers
    the candidate maximizing ``_MMR_LAMBDA * score - (1 - _MMR_LAMBDA) *
    max_similarity_to_already_selected`` — so a candidate too similar to
    what's already kept loses out to a more distinct, if lower-scoring,
    alternative."""
    pool = sorted(results, key=lambda r: r.score, reverse=True)
    if len(pool) <= k:
        return pool
    token_sets = [_tokenize_for_similarity(r.chunk.text) for r in pool]
    selected = [0]
    remaining = set(range(1, len(pool)))
    while len(selected) < k and remaining:
        best_idx, best_value = None, float("-inf")
        for idx in remaining:
            max_sim = max(_jaccard_similarity(token_sets[idx], token_sets[s]) for s in selected)
            value = _MMR_LAMBDA * pool[idx].score - (1 - _MMR_LAMBDA) * max_sim
            if value > best_value:
                best_value, best_idx = value, idx
        selected.append(best_idx)
        remaining.discard(best_idx)
    return [pool[i] for i in selected]


def _dedup_and_cap_chunks_per_document(results: list, max_chunks_per_document: int) -> list:
    """Drop exact-after-normalization text duplicates across the whole pool
    (see _dedup_chunks_by_text — this includes duplicates that span two
    different item_keys, not just two attachments of one item), then within
    each surviving document (grouped by item_key) cap to at most
    max_chunks_per_document via diversity-aware selection (see
    _select_diverse_chunks) rather than plain top-N-by-score. Returns
    everything re-sorted by score (descending).

    Applied to the RAW search pool before the top_k cutoff (see #87 and
    _SEARCH_CANDIDATE_POOL_SIZE above) — deduping first ensures a cap slot is
    never wasted on a near-identical repeat of a passage that would be
    discarded anyway, so it doesn't crowd out a genuinely different passage
    (from the same document, or — since dedup is global — from a different
    document entirely, such as a duplicate library item for the same
    article). _assemble_context's own dedup/cap pass over the final top_k
    window is then a no-op for chunks already handled here, but still
    matters for chunks that only became neighbors after the cutoff (e.g. an
    escalation retry merging a new document's chunks in)."""
    deduped_globally = _dedup_chunks_by_text(results)
    by_doc: dict[str, list] = {}
    for result in deduped_globally:
        key = result.chunk.metadata.document_metadata.item_key
        by_doc.setdefault(key, []).append(result)
    capped: list = []
    for doc_results in by_doc.values():
        capped.extend(_select_diverse_chunks(doc_results, max_chunks_per_document))
    capped.sort(key=lambda r: r.score, reverse=True)
    return capped


def _best_excluded_candidate_near_cutoff(
    capped_pool: list, top_k: int, epsilon_fraction: float
) -> bool:
    """Return True if the best candidate just outside the top_k window scores
    within epsilon_fraction of the cutoff score, relative to the pool's own
    min-max score range (see Settings.retrieval_score_proximity_epsilon for why
    the epsilon is relative, not absolute). capped_pool must already be sorted
    by score descending."""
    if epsilon_fraction <= 0 or len(capped_pool) <= top_k:
        return False
    score_range = capped_pool[0].score - capped_pool[-1].score
    if score_range <= 0:
        return False
    cutoff_score = capped_pool[top_k - 1].score
    next_score = capped_pool[top_k].score
    return (cutoff_score - next_score) <= epsilon_fraction * score_range


def _group_chunks_by_document(search_results: list) -> tuple[dict[str, list], list[str]]:
    """Group search results by item_key (a Zotero item can have several
    indexed attachments, which must still count as one document), returning
    the grouping plus document keys sorted by each document's best chunk
    score (most relevant document first)."""
    doc_chunks: dict[str, list] = {}
    doc_best_score: dict[str, float] = {}
    for result in search_results:
        key = result.chunk.metadata.document_metadata.item_key
        if key not in doc_chunks:
            doc_chunks[key] = []
            doc_best_score[key] = result.score
        doc_chunks[key].append(result)
        if result.score > doc_best_score[key]:
            doc_best_score[key] = result.score
    sorted_doc_keys = sorted(doc_chunks.keys(), key=lambda k: doc_best_score[k], reverse=True)
    return doc_chunks, sorted_doc_keys


def _assemble_context(
    doc_chunks: dict[str, list], sorted_doc_keys: list[str], max_chunks_per_document: int
) -> tuple[str, list]:
    """Build the numbered [S1]/[S2]/... context string, one source per
    document. Within each document: dedup identical-text chunks first (see
    _dedup_chunks_by_text), then cap to max_chunks_per_document via
    diversity-aware selection (see _select_diverse_chunks). Returns
    (context, doc_representatives) — doc_representatives is the
    best-scoring chunk per document, in [SN] order, used for SourceInfo
    citations."""
    context_parts = []
    doc_representatives: list = []
    for i, doc_key in enumerate(sorted_doc_keys, 1):
        results_for_doc = _dedup_chunks_by_text(doc_chunks[doc_key])
        results_for_doc = _select_diverse_chunks(results_for_doc, max_chunks_per_document)
        results_for_doc.sort(key=lambda r: (
            r.chunk.metadata.page_number or 0,
            r.chunk.metadata.chunk_index or 0,
        ))
        best_result = max(results_for_doc, key=lambda r: r.score)
        doc_representatives.append(best_result)

        doc_meta = results_for_doc[0].chunk.metadata.document_metadata
        authors_str = _format_authors(doc_meta.authors or [])
        year_str = f" ({doc_meta.year})" if doc_meta.year else ""
        attribution = f"{authors_str}{year_str} — " if authors_str or year_str else ""
        header = f"[S{i}: {attribution}{doc_meta.title or 'Unknown'}]"
        passages = []
        for result in results_for_doc:
            metadata = result.chunk.metadata
            page_label = f"[p. {metadata.page_number}] " if metadata.page_number else ""
            passages.append(f"{page_label}{result.chunk.text}")
        context_parts.append(f"{header}\n" + "\n\n".join(passages))

    context = "\n\n".join(context_parts)
    return context, doc_representatives


def _build_generation_prompt(context: str, question: str) -> str:
    return f"""
Based on the following context from academic documents, please answer the question.

Context:
{context}

Question: {question}

Provide a comprehensive answer based on the context above. Only use information from the context. If the context doesn't contain enough information to fully answer the question, state clearly what is missing and stop there — do not supplement your answer with general knowledge, guesses, or suggestions that are not grounded in and cited from the context above. In that case, after stating what is missing, add this exact line by itself as the very last line of your response, with nothing else on that line: {CONTEXT_INSUFFICIENT_MARKER}

Answer directly. Do not narrate your process or describe what you are about to do (e.g. do not write "I will look through the context" or "Here are some relevant sources:") — begin with the substantive answer itself.

Respond in the same language as the Question above (for example, if the Question is written in German, answer in German), regardless of what language the context passages above happen to be written in.

You have no tools, functions, or external APIs available. Respond only with plain natural-language prose that directly answers the question — never emit tool-call or function-call syntax.

CRITICAL CITATION RULE: The sources above are labelled [S1], [S2], [S3] etc. You MUST cite them using ONLY that notation. Every sentence that states a specific fact, feature, or claim drawn from the sources MUST end with an inline citation in that notation — if you cannot attribute a claim to a specific source, do not state it. The ONLY acceptable citation formats are:
  - [SN]        — reference to source N (e.g. [S1], [S3])
  - [SN:P]      — source N, page P — P is a plain integer, e.g. [S2:7] NOT [S2:p.7].
                  Replace P with the real page number; never write the literal
                  letter "P". If you don't know the specific page, write [SN]
                  with no colon instead.
  - [SN,SM]     — multiple sources (e.g. [S1,S2,S3])
  - [SN:P,SM:Q] — multiple sources with pages (e.g. [S1:10,S2:20])

IMPORTANT: Page numbers are integers only. Write [S1:3] not [S1:p.3].
NEVER cite a page range like [S1:305-306] — pick the single page where the cited claim
actually appears.
NEVER use plain numbers like [1] or [4] — those are bibliography references inside the documents, not source labels.
NEVER write "Source 1", "S1", or any form other than the bracket notation above.

PAGE SELECTION RULE: When citing a specific page, only cite pages that contain substantive content (arguments, analysis, findings). Do NOT cite pages that consist primarily of bibliographies, reference lists, or footnote-only content — use a different page from the same source instead, or omit the page number.
"""


class SourceInfo(BaseModel):
    """Source citation information."""
    item_id: str
    library_id: str
    title: str
    authors: list[str] = []
    year: int | None = None
    page_number: int | None = None
    text_anchor: str | None = None
    # Text of the representative chunk, truncated — the plugin highlights it in
    # the PDF when the user clicks the citation.
    snippet: str | None = None
    score: float
    chunk_id: str | None = None   # payload chunk_id backing this citation's representative
                                   # chunk — lets a follow-up turn re-fetch the same evidence
                                   # via VectorStore.get_chunks_by_ids()


class QueryResult(BaseModel):
    """RAG query result."""
    question: str
    answer: str
    sources: List[SourceInfo]
    model_name: Optional[str] = None
    agents_used: list[str] = []
    source_refs: list[str] = []   # union of every contributing source's chunk_id


def _merge_rerank_outcomes(outcomes: list) -> Optional[dict]:
    """One trace entry for every re-ranking pass of a query (None when none ran).

    Status, model and provider come from the last pass; ``scored`` and
    ``duration_ms`` add up across passes (an escalation only scores new chunks).
    """
    if not outcomes:
        return None
    last = outcomes[-1].model_dump()
    last["passes"] = len(outcomes)
    last["scored"] = sum(o.scored for o in outcomes)
    last["duration_ms"] = sum(o.duration_ms for o in outcomes)
    return last


class RAGEngine:
    """
    RAG query engine for answering questions based on indexed documents.

    Combines vector similarity search with LLM generation to provide
    answers with source citations.
    """

    def __init__(
        self,
        embedding_service: EmbeddingService,
        llm_service: LLMService,
        vector_store: VectorStore,
        settings: Settings
    ):
        """
        Initialize RAG engine.

        Args:
            embedding_service: Service for generating query embeddings.
            llm_service: Service for text generation.
            vector_store: Vector database for retrieval.
            settings: Application settings (for accessing preset configuration).
        """
        self.embedding_service = embedding_service
        self.llm_service = llm_service
        self.vector_store = vector_store
        self.settings = settings

    def _apply_lexical_fusion(self, question: str, results: list) -> list:
        """Blend BM25 into the raw candidate pool's scores when
        settings.retrieval_lexical_weight > 0 (see lexical_rerank); no-op otherwise."""
        weight = getattr(self.settings, "retrieval_lexical_weight", 0.0)
        if isinstance(weight, (int, float)) and weight > 0:
            return fuse_lexical(question, results, weight)
        return results

    def _use_embedding_mmr(self) -> bool:
        """Whether settings.retrieval_embedding_mmr_lambda enables global
        embedding-vector MMR reranking (see embedding_mmr_rerank) — also
        determines whether search() needs to fetch vectors at all."""
        lambda_param = getattr(self.settings, "retrieval_embedding_mmr_lambda", 0.0)
        return isinstance(lambda_param, (int, float)) and lambda_param > 0

    def _near_dup_threshold(self) -> float:
        """settings.retrieval_near_dup_threshold when it enables near-duplicate
        removal (see near_dup_filter), else 0."""
        threshold = getattr(self.settings, "retrieval_near_dup_threshold", 0.0)
        return threshold if isinstance(threshold, (int, float)) and threshold > 0 else 0.0

    def _apply_near_dup_filter(self, results: list) -> list:
        """Drop raw candidates near-identical (by embedding) to a higher-scoring
        one when settings.retrieval_near_dup_threshold > 0; no-op otherwise."""
        threshold = self._near_dup_threshold()
        return drop_near_duplicates(results, threshold) if threshold else results

    async def _prepare_pool(
        self, question: str, results: list, rerank_cache: dict, outcome: list,
        pool_size: Optional[int] = None,
        extra_questions: Sequence[str] = (),
    ) -> list:
        """Lexical blend, optional cross-encoder re-ranking, then embedding MMR.

        The re-ranker (the preset's ``rerank`` section, see backend.services.rerank)
        runs between the two blends so MMR diversifies by the sharper score.
        ``rerank_cache`` holds scores already computed in this query; the
        outcome of the pass is appended to ``outcome`` for the trace.
        ``pool_size`` is the pool resolved for this query (:meth:`_rerank_pool_size`);
        ``extra_questions`` are other versions of the question the re-ranker also scores
        against (the English translation, :meth:`_translation_variant`).
        """
        results = self._apply_lexical_fusion(question, results)
        preset = self.settings.get_hardware_preset()
        # isinstance, not "is not None": tests pass mock settings whose attributes are mocks.
        if isinstance(getattr(preset, "rerank", None), RerankConfig):
            results, result_outcome = await rerank_pool(
                question, results, preset, cache=rerank_cache, pool_size=pool_size or None,
                extra_questions=extra_questions,
            )
            outcome.append(result_outcome)
        return self._apply_embedding_mmr(results)

    def _searched_chunk_count(self, library_ids: List[str]) -> int:
        """Total chunks of the searched libraries, from their index metadata (0 when unknown)."""
        total = 0
        for library_id in library_ids:
            try:
                count = getattr(self.vector_store.get_library_metadata(library_id), "total_chunks", 0)
            except Exception as exc:  # the count only tunes the pool; never fail a query over it
                logger.debug(f"No chunk count for library {library_id}: {exc}")
                continue
            if isinstance(count, int) and not isinstance(count, bool):
                total += count
        return total

    async def _rerank_pool_size(self, library_ids: List[str]) -> int:
        """The re-ranking pool size for this query when re-ranking runs, else 0.

        The caller's ``rerank_pool_size``, else the preset's ``pool_size`` scaled to the
        searched libraries' chunk count (``backend.services.rerank.scaled_pool_size``).
        The vector search must fetch at least that many candidates: the re-ranker only
        rescores what the search returned, so a pool above the engine's own candidate
        pool would otherwise have no effect.
        """
        cfg = getattr(self.settings.get_hardware_preset(), "rerank", None)
        if not isinstance(cfg, RerankConfig) or not current_rerank_request().enabled:
            return 0
        if current_rerank_request().pool_size is not None:
            return effective_pool_size(cfg)
        chunks = await asyncio.to_thread(self._searched_chunk_count, library_ids or [])
        return effective_pool_size(cfg, chunks)

    async def _translation_variant(self, question: str) -> tuple[Optional[str], Optional[list[float]]]:
        """The English translation of a non-English question and its embedding, or (None, None).

        Only when ``settings.retrieval_query_translation`` is on and the question looks
        non-English (``_looks_like_non_english``); English questions cost nothing extra.
        Any failure leaves the query with the question alone (see query_translation).
        """
        if getattr(self.settings, "retrieval_query_translation", False) is not True:
            return None, None
        if not _looks_like_non_english(question):
            return None, None
        translation = await translate_question(self.llm_service, question)
        if not translation:
            return None, None
        try:
            return translation, await self.embedding_service.embed_query(translation)
        except Exception as exc:  # the translation only widens retrieval; never fail the query over it
            logger.warning(f"Embedding the translated question failed ({type(exc).__name__}: {exc})")
            return None, None

    async def _search_variants(
        self, vectors: list[list[float]], head_size: int = 0, **search_kwargs
    ) -> tuple[list, int]:
        """One vector search per question version; returns ``(results, rerank_head)``.

        Several lists are fused by reciprocal rank. The re-ranker then has to see each
        list's own top ``head_size`` (the re-ranking pool), not just the first
        ``head_size`` of the fused list, which interleaves the lists and so holds only
        about half of each one's depth: a passage at rank 204 of the question's own
        search would otherwise never be rescored (spot check, 2.15M-chunk library).
        The union of those tops is moved to the front, in fused order, and its size is
        returned as the pool to rescore. With one list (or no re-ranking) the results
        are unchanged and ``head_size`` is returned as is.
        """
        lists = [
            await asyncio.to_thread(self.vector_store.search, query_vector=vector, **search_kwargs)
            for vector in vectors
        ]
        if len(lists) == 1:
            return lists[0], head_size
        fused = fuse_ranked_lists(lists)
        if head_size <= 0:
            return fused, head_size
        keep = {
            r.chunk.metadata.chunk_id
            for results in lists
            for r in sorted(results, key=lambda r: r.score, reverse=True)[:head_size]
        }
        head = [r for r in fused if r.chunk.metadata.chunk_id in keep]
        tail = [r for r in fused if r.chunk.metadata.chunk_id not in keep]
        return head + tail, len(head)

    async def _search_with_sub_queries(
        self, question: str, results: list, search_kwargs: dict
    ) -> list:
        """When settings.retrieval_query_decomposition > 0, also search with
        LLM-written sub-queries and fuse all ranked lists (see
        query_decomposition); otherwise return ``results`` unchanged.

        The fused pool is usually larger than one search's candidate pool, so
        the escalation retry (which only fires when a search hit its fetch
        limit) does not run on top of it: the sub-queries already widen the pool.
        A failed or empty decomposition falls back to the original results.
        """
        max_queries = getattr(self.settings, "retrieval_query_decomposition", 0)
        if not isinstance(max_queries, int) or isinstance(max_queries, bool) or max_queries <= 0:
            return results
        try:
            text = await self.llm_service.generate(
                prompt=build_decomposition_prompt(question, max_queries), max_tokens=300, temperature=0.0
            )
        except Exception as exc:  # decomposition is an optional improvement, never fatal
            logger.warning(f"Query decomposition failed ({type(exc).__name__}: {exc}); using the question only")
            return results
        sub_queries = parse_sub_queries(text, max_queries, question)
        logger.info(f"Query decomposition: {sub_queries}")
        if not sub_queries:
            return results
        lists = [results]
        for sub_query in sub_queries:
            vector = await self.embedding_service.embed_query(sub_query)
            lists.append(await asyncio.to_thread(self.vector_store.search, query_vector=vector, **search_kwargs))
        return fuse_ranked_lists(lists)

    def _apply_embedding_mmr(self, results: list) -> list:
        """Re-rank the raw candidate pool by embedding-vector MMR when
        settings.retrieval_embedding_mmr_lambda > 0; no-op otherwise. Requires
        results to carry chunk.embedding (see _use_embedding_mmr/search's
        with_vectors).

        Deduping exact-text duplicates first matters here specifically: two
        item_keys holding the same underlying article (e.g. the gold library's
        deliberately-duplicated lorenzetti2013 entry, 6MC3G9EV/GQMHNT7V — see
        dee8114) have identical embeddings for the same passage. Without
        deduping first, MMR sees each duplicate as if it were a second,
        independent data point rather than a repeat, so it doesn't get
        penalized as a near-duplicate of itself — both copies' chunks can end
        up ranked high, exactly the dilution MMR is meant to reduce. The
        later per-document dedup+cap's own dedup pass is then a no-op here
        (already deduped), same as for the lexical-fusion-then-dedup order
        above it."""
        lambda_param = getattr(self.settings, "retrieval_embedding_mmr_lambda", 0.0)
        if isinstance(lambda_param, (int, float)) and lambda_param > 0:
            results = _dedup_chunks_by_text(results)
            return rerank_embedding_mmr(results, lambda_param)
        return results

    async def query(
        self,
        question: str,
        library_ids: List[str],
        top_k: int = 5,
        min_score: float = 0.3,  # Fallback default, should use preset value from API layer
        filters: Optional[MetadataFilters] = None,
        trace: Optional[TraceCollector] = None,
        diversity_floor: int = _DIVERSITY_FLOOR,
        diversity_escalation_factor: int = _DIVERSITY_ESCALATION_FACTOR,
        diversity_escalation_max_top_k: int = _DIVERSITY_ESCALATION_MAX_TOP_K,
        max_chunks_per_document: int = _MAX_CHUNKS_PER_DOCUMENT,
        low_diversity_available_floor: int = _LOW_DIVERSITY_AVAILABLE_FLOOR,
        enable_quality_self_review: bool = False,
        search_candidate_pool_size: int = _SEARCH_CANDIDATE_POOL_SIZE,
    ) -> QueryResult:
        """
        Answer a question using RAG.

        Args:
            question: User's question.
            library_ids: List of library IDs to search.
            top_k: Number of chunks to retrieve.
            min_score: Minimum similarity score threshold (default: from preset, fallback 0.3).
            diversity_floor: Minimum distinct documents before retrieval escalates to a
                larger top_k (see module docstring above _DIVERSITY_FLOOR).
            diversity_escalation_factor: Multiplier applied to top_k when escalating.
            diversity_escalation_max_top_k: Ceiling on the escalated top_k.
                Escalation can also be triggered independently of diversity by
                settings.retrieval_score_proximity_epsilon (default 0, off) — see
                _best_excluded_candidate_near_cutoff and that setting's docstring.
            max_chunks_per_document: Cap on chunks from a single document, applied
                before the top_k cutoff (see _dedup_and_cap_chunks_per_document) and
                again (as a no-op safety net) in the assembled context.
            low_diversity_available_floor: Minimum distinct available sources before the
                low-citation-diversity retry guard checks the answer (see
                _LOW_DIVERSITY_AVAILABLE_FLOOR above).
            enable_quality_self_review: When True, if the generated answer's
                citation coverage looks thin (see _thin_context_coverage),
                retry once with escalated retrieval before returning, and
                keep whichever answer has fewer detectable quality issues.
                Default False — doubles latency on queries that trigger it.
            search_candidate_pool_size: Raw chunk pool size fetched from the vector
                store before the per-document dedup+cap and the top_k cutoff (see
                module docstring above _SEARCH_CANDIDATE_POOL_SIZE).

        Returns:
            Query result with answer and source citations.
        """
        logger.info(f"Processing RAG query: {question}")
        t_start = time.monotonic()

        # Step 1: Generate embedding for question
        logger.debug("Generating query embedding...")
        query_embedding = await self.embedding_service.embed_query(question)
        embedding_model = getattr(self.embedding_service, "model_name", "unknown")
        translation, translation_embedding = await self._translation_variant(question)
        search_vectors = [query_embedding] + ([translation_embedding] if translation_embedding else [])
        extra_questions = [translation] if translation else []

        # Step 2: Search vector database for relevant chunks. Fetch a raw candidate
        # pool larger than top_k, then dedup+cap how many chunks any one document
        # contributes BEFORE the top_k cutoff — otherwise a few documents with many
        # near-duplicate/high-scoring chunks can occupy the entire window and crowd
        # out a genuinely relevant, less-chunked document (see #87 and
        # _SEARCH_CANDIDATE_POOL_SIZE above).
        rerank_pool_size = await self._rerank_pool_size(library_ids)
        candidate_pool_size = max(top_k, search_candidate_pool_size, rerank_pool_size)
        logger.debug(
            f"Searching for top {top_k} chunks (candidate pool {candidate_pool_size}) "
            f"in libraries: {library_ids}"
        )
        active_filters = filters if filters and not filters.is_empty() else None
        fetch_vectors = self._use_embedding_mmr() or self._near_dup_threshold() > 0
        raw_results, rerank_head = await self._search_variants(
            search_vectors,
            head_size=rerank_pool_size,
            limit=candidate_pool_size,
            score_threshold=min_score,
            library_ids=library_ids if library_ids else None,
            filters=active_filters,
            with_vectors=fetch_vectors,
        )

        raw_results = await self._search_with_sub_queries(question, raw_results, dict(
            limit=candidate_pool_size,
            score_threshold=min_score,
            library_ids=library_ids if library_ids else None,
            filters=active_filters,
            with_vectors=fetch_vectors,
        ))

        if not raw_results:
            logger.warning("No relevant chunks found for query")
            return QueryResult(
                question=question,
                answer="I couldn't find any relevant information in the indexed documents to answer this question.",
                sources=[]
            )

        rerank_cache: dict[str, float] = {}
        rerank_outcomes: list[RerankOutcome] = []
        raw_results = await self._prepare_pool(
            question, raw_results, rerank_cache, rerank_outcomes, rerank_head, extra_questions
        )

        capped_pool = _dedup_and_cap_chunks_per_document(
            self._apply_near_dup_filter(raw_results), max_chunks_per_document
        )
        search_results = capped_pool[:top_k]

        logger.info(f"Retrieved {len(search_results)} relevant chunks")

        # Escalate once if the raw search hit the candidate-pool fetch limit (not
        # the corpus limit) — meaning more chunks may exist beyond what was
        # fetched — and the capped, top_k-cut window still came back dominated by
        # too few distinct documents. Both this check and the post-generation
        # thin-context check below (gated on enable_quality_self_review) can fire
        # independently — they detect different failure modes (structural
        # retrieval narrowness vs. answer-quality degradation) and are not a
        # strict superset of each other. The post-generation block only runs if
        # this one didn't already fire, so a query only ever spends one
        # escalation retry regardless of which mechanism catches the problem first.
        escalated = False
        if len(raw_results) == candidate_pool_size and top_k < diversity_escalation_max_top_k:
            unique_doc_count = len({
                r.chunk.metadata.document_metadata.item_key
                for r in search_results
            })
            score_proximity_epsilon = getattr(self.settings, "retrieval_score_proximity_epsilon", 0.0)
            score_proximity_triggered = (
                isinstance(score_proximity_epsilon, (int, float))
                and _best_excluded_candidate_near_cutoff(capped_pool, top_k, score_proximity_epsilon)
            )
            if unique_doc_count < diversity_floor or score_proximity_triggered:
                escalated_top_k = min(top_k * diversity_escalation_factor, diversity_escalation_max_top_k)
                escalated_candidate_pool_size = candidate_pool_size * diversity_escalation_factor
                reason = (
                    f"diversity low ({unique_doc_count} documents from top_k={top_k})"
                    if unique_doc_count < diversity_floor
                    else "best excluded candidate near the top_k cutoff score"
                )
                logger.info(
                    f"Retrieval escalation triggered ({reason}); "
                    f"escalating to top_k={escalated_top_k} (candidate pool {escalated_candidate_pool_size})"
                )
                escalated_raw_results, escalated_head = await self._search_variants(
                    search_vectors,
                    head_size=rerank_pool_size,
                    limit=escalated_candidate_pool_size,
                    score_threshold=min_score,
                    library_ids=library_ids if library_ids else None,
                    filters=active_filters,
                    with_vectors=fetch_vectors,
                )
                if len(escalated_raw_results) > len(raw_results):
                    raw_results = await self._prepare_pool(
                        question, escalated_raw_results, rerank_cache, rerank_outcomes, escalated_head, extra_questions
                    )
                    capped_pool = _dedup_and_cap_chunks_per_document(
                        self._apply_near_dup_filter(raw_results), max_chunks_per_document
                    )
                    search_results = capped_pool[:escalated_top_k]
                    escalated = True
                    logger.info(f"Escalated retrieval returned {len(search_results)} chunks")

        # Group chunks by document (item_key — a Zotero item can have several indexed
        # attachments, e.g. multiple PDF versions of the same paper, which must still
        # count as one document), preserving all relevant passages. This gives the LLM
        # real content (not just the highest-scoring chunk, which is often a
        # bibliography/reference section) while still assigning one source number per
        # document so citations are not repetitively labelled [1], [2], [3] for the
        # same paper.
        doc_chunks, sorted_doc_keys = _group_chunks_by_document(search_results)
        logger.info(f"Grouped into {len(sorted_doc_keys)} unique documents for context")

        # Step 3: Assemble context — one numbered source per document, all its chunks
        # listed (deduped by text, then capped per document — see _assemble_context).
        context, doc_representatives = _assemble_context(doc_chunks, sorted_doc_keys, max_chunks_per_document)

        # Step 4: Generate prompt with context
        prompt = _build_generation_prompt(context, question)

        logger.debug(f"Generated prompt with {len(context)} characters of context")

        # Step 5: Get LLM completion
        # Use max_answer_tokens from preset configuration (calibrated for each model)
        preset = self.settings.get_hardware_preset()
        max_tokens = preset.llm.max_answer_tokens

        logger.debug(f"Generating answer with LLM (max_tokens={max_tokens})...")
        t_llm = time.monotonic()
        final_prompt = prompt
        answer = await self.llm_service.generate(
            prompt=final_prompt,
            max_tokens=max_tokens,
            temperature=0.7
        )

        available_sources = len(sorted_doc_keys)
        reinforcement = _quality_issue_reinforcement(
            answer, available_sources, low_diversity_available_floor, question
        )
        if reinforcement:
            logger.warning(
                f"LLM answer had a quality issue; retrying once. {reinforcement} "
                f"Original answer: {answer[:200]!r}"
            )
            final_prompt = prompt + f"\n\nIMPORTANT: {reinforcement}"
            answer = await self.llm_service.generate(
                prompt=final_prompt,
                max_tokens=max_tokens,
                temperature=0.7
            )
            if _quality_issue_reinforcement(answer, available_sources, low_diversity_available_floor, question):
                logger.warning(
                    f"Retry still had a quality issue; using it anyway: {answer[:200]!r}"
                )

        quality_review: Optional[dict] = None
        if (
            enable_quality_self_review
            and not escalated
            and top_k < diversity_escalation_max_top_k
            and _thin_context_coverage(answer, available_sources, low_diversity_available_floor)
        ):
            escalated_top_k = min(top_k * diversity_escalation_factor, diversity_escalation_max_top_k)
            escalated_candidate_pool_size = candidate_pool_size * diversity_escalation_factor
            logger.info(
                f"Thin context coverage detected; escalating retrieval to "
                f"top_k={escalated_top_k} (candidate pool {escalated_candidate_pool_size}) and regenerating once"
            )
            retry_raw_results, retry_head = await self._search_variants(
                search_vectors,
                head_size=rerank_pool_size,
                limit=escalated_candidate_pool_size,
                score_threshold=min_score,
                library_ids=library_ids if library_ids else None,
                filters=active_filters,
                with_vectors=fetch_vectors,
            )
            retry_improved = False
            if len(retry_raw_results) > len(raw_results):
                retry_pool = await self._prepare_pool(
                    question, retry_raw_results, rerank_cache, rerank_outcomes, retry_head, extra_questions
                )
                retry_capped_pool = _dedup_and_cap_chunks_per_document(
                    self._apply_near_dup_filter(retry_pool), max_chunks_per_document,
                )
                retry_search_results = retry_capped_pool[:escalated_top_k]
                retry_doc_chunks, retry_sorted_doc_keys = _group_chunks_by_document(retry_search_results)
                retry_context, retry_doc_representatives = _assemble_context(
                    retry_doc_chunks, retry_sorted_doc_keys, max_chunks_per_document
                )
                retry_prompt = _build_generation_prompt(retry_context, question)
                retry_answer = await self.llm_service.generate(
                    prompt=retry_prompt, max_tokens=max_tokens, temperature=0.7
                )
                original_issues = _count_quality_issues(
                    answer, available_sources, low_diversity_available_floor, question
                )
                retry_issues = _count_quality_issues(
                    retry_answer, len(retry_sorted_doc_keys), low_diversity_available_floor, question
                )
                retry_improved = retry_issues < original_issues
                if retry_improved:
                    answer = retry_answer
                    final_prompt = retry_prompt
                    context = retry_context
                    search_results = retry_search_results
                    sorted_doc_keys = retry_sorted_doc_keys
                    doc_representatives = retry_doc_representatives
                    available_sources = len(sorted_doc_keys)
                    escalated = True
            quality_review = {
                "triggered": True,
                "reason": "thin_context_coverage",
                "retry_improved": retry_improved,
            }

        llm_duration_ms = int((time.monotonic() - t_llm) * 1000)

        logger.info("Answer generated successfully")

        # Step 6: Extract source citations (one per unique document, matching LLM context order)
        sources = []
        for result in doc_representatives:
            chunk = result.chunk
            metadata = chunk.metadata
            doc_meta = metadata.document_metadata

            source = SourceInfo(
                item_id=doc_meta.item_key or "unknown",
                library_id=doc_meta.library_id,
                title=doc_meta.title or "Unknown Document",
                authors=doc_meta.authors or [],
                year=doc_meta.year,
                # Don't set page_number here: the representative chunk for a deduplicated
                # document may come from any page (e.g. a bibliography section).  Inline
                # citations get the correct page via the LLM's explicit [N:P] notation
                # (passed as pageOverride in buildZoteroPDFURI); bibliography links open
                # the PDF at its natural start when page is absent.
                page_number=None,
                text_anchor=metadata.text_preview,
                snippet=(chunk.text or "")[:1200],
                score=result.score,
                chunk_id=metadata.chunk_id,
            )
            sources.append(source)

        if trace is not None:
            scores = [r.score for r in search_results]
            chunk_traces = [
                ChunkTrace(
                    item_key=r.chunk.metadata.document_metadata.item_key or "",
                    attachment_key=r.chunk.metadata.document_metadata.attachment_key,
                    title=r.chunk.metadata.document_metadata.title or "",
                    authors=r.chunk.metadata.document_metadata.authors or [],
                    year=r.chunk.metadata.document_metadata.year,
                    page_number=r.chunk.metadata.page_number,
                    score=r.score,
                    text_preview=r.chunk.metadata.text_preview,
                    vector_score=r.vector_score,
                    pre_rerank_rank=r.pre_rerank_rank,
                )
                for r in search_results
            ]
            retrieval_trace = RetrievalTrace(
                embedding_model=embedding_model,
                embedding_dims=len(query_embedding),
                search_params={
                    "top_k": top_k,
                    "min_score": min_score,
                    "library_ids": library_ids,
                    "filters": active_filters.model_dump() if active_filters else None,
                },
                escalated=escalated,
                translated_query=translation,
                raw_results_count=len(search_results),
                score_stats={
                    "min": min(scores),
                    "max": max(scores),
                    "avg": sum(scores) / len(scores),
                },
                documents_grouped=len(sorted_doc_keys),
                chunks=chunk_traces,
                rerank=_merge_rerank_outcomes(rerank_outcomes),
            )
            trace.record(AgentExecutionTrace(
                agent_name="rag",
                retrieval=retrieval_trace,
                catalog_results=None,
                context_text=context,
                sources_count=len(sources),
                duration_ms=int((time.monotonic() - t_start) * 1000),
                quality_review=quality_review,
            ))
            trace.record(LLMCallTrace(
                call_type="rag_generation",
                model=self.llm_service.model_name,
                prompt=final_prompt,
                response=answer,
                temperature=0.7,
                max_tokens=max_tokens,
                duration_ms=llm_duration_ms,
                timestamp=datetime.now(timezone.utc).isoformat(),
            ))

        return QueryResult(
            question=question,
            answer=_strip_insufficient_context_marker(answer),
            sources=sources
        )
