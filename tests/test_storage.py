from pathlib import Path

from app.services.storage import StorageService


def test_normalize_removes_parent_segments() -> None:
    service = StorageService()
    assert service.normalize("../../iso/linux") == "iso/linux"


def test_safe_name_rejects_path_separator() -> None:
    service = StorageService()

    try:
        service._safe_name("linux/ubuntu")
    except Exception:
        return

    raise AssertionError("Le séparateur doit être refusé.")
