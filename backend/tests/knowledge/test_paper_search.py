"""The palette must not ship entire transcripts or material files."""
import httpx
import pytest


@pytest.mark.parametrize("endpoint", ["mentions", "search"])
async def test_lookup(kb_client: httpx.AsyncClient, endpoint: str) -> None:
    (await kb_client.post("/kb/library", json={"path": None})).raise_for_status()
    for title in ("Дальний берег", "Берег дальний", "Другой текст"):
        (await kb_client.post("/kb/materials/text", json={
            "title": title, "folder_id": "fld-inbox", "text": "internal text 4343", "to_wiki": False,
        })).raise_for_status()
    path = "/kb/paper/" + endpoint
    result = await kb_client.get(path, params={"q": "Берег", "limit": 1})
    result.raise_for_status()
    assert len(result.json()["materials"]) == 1
    assert "internal text" not in result.text
    assert "source_file" not in result.text
    assert (await kb_client.get(path, params={"q": "x", "limit": 1000})).status_code == 422
    if endpoint == "mentions":
        response = await kb_client.get(path, params={"q": "дал берег"})
        assert len(response.json()["materials"]) == 2
        assert all(m["kind"] == "text" for m in response.json()["material_meta"].values())
        assert (await kb_client.get(path)).json()["folders"]
    else:
        response = await kb_client.get(path, params={"q": "4343"})
        assert len(response.json()["materials"]) == 3
        assert response.json()["elapsed"] >= 0
        assert all(m["refs"] == [] for m in response.json()["materials"])


async def test_answer_language(kb_client: httpx.AsyncClient) -> None:
    (await kb_client.post("/kb/library", json={"path": None})).raise_for_status()
    path = "/kb/paper/language"
    assert (await kb_client.get(path)).json() == {"output_language": "same"}
    for language in ("ru", "de", "same"):
        expected = {"output_language": language}
        assert (await kb_client.put(path, json=expected)).json() == expected
        assert (await kb_client.get(path)).json() == expected
    assert (await kb_client.put(path, json={"output_language": "other"})).status_code == 422
    assert (await kb_client.get(path)).json() == {"output_language": "same"}
