import sqlite3

import pytest

from log_agent.sessions import SessionStore

from .test_web import OWNER, SESSION, WRITE, client_for, first_line
from .test_web import demo as demo


@pytest.mark.parametrize("shared", [False, True])
def test_turn_source_does_not_rebind(demo, shared):
    db, log, code = demo
    client = client_for(db, redact_owner=False)
    base, headers = f"/api/sessions/{SESSION}", OWNER
    if shared:
        token = client.post(f"{base}/shares", json={}, headers=WRITE).json()["token"]
        base, headers = f"/api/share/{token}", {}

    def read(source, **params):
        return client.get(f"{base}/source", headers=headers, params={"source": source, "start": 1, **params})

    new = log.parent / "other" / log.name
    new.parent.mkdir()
    new.write_text("replacement\n", encoding="utf-8")
    with sqlite3.connect(db) as conn:
        store = SessionStore(conn)
        store.touch(SESSION, [str(new), str(log)], [str(code)], "test")
        hit = read("log/0", turn=1, start=first_line(log, "payment failed"))
        assert hit.status_code == 200 and "payment failed" in hit.text
        if shared:
            assert "13812345678" not in hit.text and str(log.parent) not in hit.text
        store.touch(SESSION, [str(new)], [], "test")

    for source in (log.name, "log/0", str(log), "app/order.py"):
        response = read(source, turn=1)
        assert response.status_code == 409 and str(log.parent) not in response.text
    assert "replacement" in read(log.name).text
    assert read(log.name, turn=9).status_code == 404
    if shared:
        for path in ("turns/1", "export?turn=1&format=json"):
            report = client.get(f"{base}/{path}")
            assert report.status_code == 200 and str(log.parent) not in report.text
