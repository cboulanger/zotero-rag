"""The VectorStore singleton is reopened on later requests when startup failed."""

import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from backend import dependencies


def _app(store=None):
    return SimpleNamespace(state=SimpleNamespace(vector_store=store))


class VectorStoreReconnectTest(unittest.TestCase):
    def setUp(self):
        dependencies._vector_store_last_attempt = float("-inf")

    def test_returns_existing_store_without_reconnecting(self):
        store = MagicMock()
        request = SimpleNamespace(app=_app(store))
        with patch("backend.dependencies.make_vector_store") as make:
            self.assertIs(dependencies.get_vector_store(request), store)
            make.assert_not_called()

    def test_opens_missing_store_and_keeps_it(self):
        store = MagicMock()
        app = _app()
        request = SimpleNamespace(app=app)
        with patch("backend.dependencies.make_vector_store", return_value=store) as make:
            self.assertIs(dependencies.get_vector_store(request), store)
            self.assertIs(app.state.vector_store, store)
            self.assertIs(dependencies.get_vector_store(request), store)
            make.assert_called_once()

    def test_failed_attempts_are_rate_limited(self):
        app = _app()
        with patch("backend.dependencies.time.monotonic", return_value=1000.0), \
             patch("backend.dependencies.make_vector_store", side_effect=ConnectionError("down")) as make:
            self.assertIsNone(dependencies.reconnect_vector_store(app))
            self.assertIsNone(dependencies.reconnect_vector_store(app))
            make.assert_called_once()
        store = MagicMock()
        later = 1000.0 + dependencies.VECTOR_STORE_RETRY_INTERVAL_S
        with patch("backend.dependencies.time.monotonic", return_value=later), \
             patch("backend.dependencies.make_vector_store", return_value=store):
            self.assertIs(dependencies.reconnect_vector_store(app), store)
        self.assertIs(app.state.vector_store, store)


if __name__ == "__main__":
    unittest.main()
