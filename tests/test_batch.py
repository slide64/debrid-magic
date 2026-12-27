"""Integration tests with isolated storage and simulated AllDebrid/aria2."""
import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import FastAPI

from app.api.routers import downloads, links, magnets, storage
from app.core.errors import AppError
from app.db import database
from app.services import downloads as jobs
from app.services import storage as storage_module
from app.services.files import flatten, safe_name
from app.providers.alldebrid import AllDebridProvider


class BatchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name) / "storage"
        root.mkdir()
        (root / "destination").mkdir()
        self.root = root
        self.addCleanup(patch.stopall)
        patch.object(database, "settings", type("Config", (), {"database_path": str(Path(self.temp.name) / "db.sqlite3")})()).start()
        patch.object(storage_module, "settings", type("Config", (), {"storage_root": str(root)})()).start()
        database.init_database()
        app = FastAPI()
        for module in (downloads, links, magnets, storage):
            app.include_router(module.router)
        self.app = app

    async def api(self, method, path, **kwargs):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://test") as client:
            return await client.request(method, path, **kwargs)

    async def test_batch_and_recent_and_handoff(self):
        body = {"destination": "destination", "torrents": ["12"], "items": [
            {"source_link": "https://example.com/1", "filename": "", "relative_dir": "folder"},
            {"source_link": "https://example.com/1", "filename": "", "relative_dir": "folder"},
        ]}
        r = await self.api("POST", "/api/downloads/batch", json=body)
        self.assertEqual(r.status_code, 202)
        self.assertEqual(r.json()["queued"], 2)
        r = await self.api("GET", "/api/storage/recent")
        self.assertEqual(r.json()["recent"], ["destination"])
        first = jobs.claim_job()
        with patch.object(jobs.alldebrid, "unlock", AsyncMock(return_value={"link":"https://download.example.com/f", "filename":"actual.txt"})), patch.object(jobs.aria2, "add_uri", AsyncMock(return_value="gid1")) as add:
            await jobs.queue_download(first["source_link"], first["filename"], first["destination"], first["relative_dir"], first["id"])
            add.assert_awaited_once_with("https://download.example.com/f", str(self.root / "destination" / "folder"), "actual.txt")
        self.assertEqual(len(jobs.list_queue()), 1)
        second = jobs.claim_job()
        self.assertEqual(second["kind"], "torrent")
        files = flatten([{"n":"top","e":[{"n":"a.txt","s":1,"l":"https://example.com/a"},{"n":"nested","e":[{"n":"b.txt","s":2,"l":"https://example.com/b"}]}]}])
        jobs.finish_torrent(second, files)
        self.assertEqual([x["relative_dir"] for x in jobs.list_queue()], ["top", "top/nested"])

    async def test_workers_expand_and_submit_without_browser(self):
        jobs.enqueue_batch("destination", [], ["123"])
        file = {"n":"sample.txt","l":"https://example.com/source","s":100}
        with patch.object(jobs.alldebrid, "magnet_files", AsyncMock(return_value=[file])), patch.object(jobs.alldebrid, "unlock", AsyncMock(return_value={"link":"https://example.com/direct"})), patch.object(jobs.aria2, "add_uri", AsyncMock(return_value="gid")) as add:
            task = asyncio.create_task(jobs.worker())
            try:
                for _ in range(100):
                    if not jobs.list_queue():
                        break
                    await asyncio.sleep(.02)
                self.assertEqual(jobs.list_queue(), [])
                add.assert_awaited_once()
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_preserve_history_and_favorites_on_migration(self):
        with database.connect() as conn:
            conn.execute("INSERT INTO storage_favorites VALUES ('destination','Destination',1)")
            conn.execute("INSERT INTO download_history(filename,destination,aria_gid,created_at) VALUES ('old.txt','destination','old',1)")
        database.init_database()
        with database.connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM storage_favorites").fetchone()[0],1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM download_history").fetchone()[0],1)

    async def test_saved_history_dedup_and_partial_failure(self):
        async def sample(history=False):
            return [{"link":"https://example.com/a","filename":"a","date":2}] if history else [{"link":"https://example.com/a","filename":"a","date":1},{"link":"https://example.com/b","filename":"b","date":3}]
        with patch.object(links.alldebrid, "user_links", side_effect=sample):
            result = (await self.api("GET", "/api/links")).json()
        self.assertEqual(len(result["links"]), 2)
        self.assertEqual(result["links"][1]["sources"], ["saved", "history"])
        async def partial(history=False):
            if history:
                raise AppError("indisponible")
            return [{"link":"https://example.com/a","filename":"a"}]
        with patch.object(links.alldebrid, "user_links", side_effect=partial):
            result = (await self.api("GET", "/api/links")).json()
        self.assertEqual(len(result["links"]), 1)
        self.assertEqual(len(result["warnings"]), 1)

    async def test_delete_magnets_deduplicates_and_refuses_queued_torrent(self):
        jobs.enqueue_batch("destination",[],["12"])
        with patch.object(magnets.alldebrid,"delete_magnet",AsyncMock()) as delete:
            response = await self.api("POST","/api/magnets/delete-batch",json={"ids":["12","13","13"]})
        self.assertEqual(response.status_code,200)
        result = response.json()
        self.assertEqual(result["deleted"],["13"])
        self.assertEqual(result["failed"][0]["id"],"12")
        self.assertIn("préparation",result["failed"][0]["error"])
        delete.assert_awaited_once_with("13")
        self.assertEqual(len(jobs.list_queue()),1)

    async def test_delete_magnets_blocks_queued_files_of_selected_torrent(self):
        jobs.enqueue_batch("destination",[{"source_link":"https://example.com/a","filename":"a.txt"}],[])
        with patch.object(magnets.alldebrid,"magnets",AsyncMock(return_value=[{"id":12,"statusCode":4},{"id":13,"statusCode":6}])), patch.object(magnets.alldebrid,"magnet_files",AsyncMock(return_value=[{"n":"a.txt","l":"https://example.com/a","s":100}])), patch.object(magnets.alldebrid,"delete_magnet",AsyncMock()) as delete:
            response = await self.api("POST","/api/magnets/delete-batch",json={"ids":["12","13"]})
        self.assertEqual(response.json()["deleted"],["13"])
        self.assertEqual(response.json()["failed"][0]["id"],"12")
        delete.assert_awaited_once_with("13")

    async def test_delete_magnets_invalid_id_never_reaches_provider(self):
        with patch.object(magnets.alldebrid,"delete_magnet",AsyncMock()) as delete:
            response=await self.api("POST","/api/magnets/delete-batch",json={"ids":["12","invalid"]})
        self.assertEqual(response.status_code,400)
        delete.assert_not_awaited()

    async def test_delete_magnets_stops_batch_on_upstream_unavailable(self):
        from app.providers.alldebrid import AllDebridUnavailable
        with patch.object(magnets.alldebrid,"delete_magnet",AsyncMock(side_effect=[None,AllDebridUnavailable("indisponible")])) as delete:
            response=await self.api("POST","/api/magnets/delete-batch",json={"ids":["12","13","14"]})
        result=response.json()
        self.assertEqual(result["deleted"],["12"])
        self.assertTrue(result["interrupted"])
        self.assertEqual([x["id"] for x in result["failed"]],["13","14"])
        self.assertEqual(delete.await_count,2)

    async def test_delete_saved_links_deduplicates_and_never_purges_history(self):
        url="https://example.com/a"
        with patch.object(links.alldebrid,"delete_saved_links",AsyncMock()) as delete, patch.object(links.alldebrid,"purge_history",AsyncMock()) as purge:
            res=await self.api("POST","/api/links/delete-batch",json={"links":[url,url]})
            self.assertEqual(res.json()["deleted"],[url])
            delete.assert_awaited_once_with([url])
            purge.assert_not_awaited()

    async def test_empty_saved_deletion_refused_and_history_requires_explicit_confirmation(self):
        with patch.object(links.alldebrid,"delete_saved_links",AsyncMock()) as delete, patch.object(links.alldebrid,"purge_history",AsyncMock()) as purge:
            for body in ({"links":[]},{"links":[""]},{"links":["  "]}):
                res=await self.api("POST","/api/links/delete-batch",json=body)
                self.assertGreaterEqual(res.status_code,400)
            delete.assert_not_awaited()
            for body in ({},{"confirm_all":False}):
                res=await self.api("POST","/api/links/history/purge",json=body)
                self.assertGreaterEqual(res.status_code,400)
            purge.assert_not_awaited()
            res=await self.api("POST","/api/links/history/purge",json={"confirm_all":True})
            self.assertEqual(res.status_code,200)
            purge.assert_awaited_once()

    async def test_provider_delete_methods_use_exact_documented_form_parameters(self):
        from urllib.parse import parse_qs
        calls=[]
        async def handler(request):
            calls.append((request.method,request.url.path,parse_qs(request.content.decode())))
            return httpx.Response(200,json={"status":"success","data":{"message":"deleted"}})
        provider=AllDebridProvider()
        provider._client=httpx.AsyncClient(transport=httpx.MockTransport(handler))
        self.addAsyncCleanup(provider.close)
        provider._magnet_cache=[{"id":42}]
        provider._magnet_until=10**12
        with patch.object(provider,"_headers",return_value={"Authorization":"Bearer test"}):
            await provider.delete_magnet("42")
            await provider.delete_saved_links(["https://example.com/a","https://example.com/b"])
            await provider.purge_history()
            with self.assertRaises(AppError):
                await provider.delete_saved_links([])
        self.assertEqual(calls,[
            ("POST","/v4/magnet/delete",{"id":["42"]}),
            ("POST","/v4/user/links/delete",{"links[]":["https://example.com/a","https://example.com/b"]}),
            ("POST","/v4/user/history/delete",{}),
        ])
        self.assertIsNone(provider._magnet_cache)
        self.assertEqual(provider._magnet_until,0)

    async def test_folder_listing_and_delete_confirmation(self):
        folder = self.root / "destination"
        (folder / "test.txt").write_text("ok")
        r = await self.api("GET", "/api/storage?folders_only=true")
        self.assertEqual(r.json()["folders"][0]["name"], "destination")
        self.assertNotIn("entries", r.json())
        with patch.object(storage.aria2, "downloads", AsyncMock(return_value=[])):
            r = await self.api("DELETE", "/api/storage/entries?path=destination")
            self.assertEqual(r.status_code, 400)
            self.assertIn("pas vide", r.json()["error"])
            self.assertTrue(folder.exists())
            r = await self.api("DELETE", "/api/storage/entries?path=destination&recursive=true")
            self.assertEqual(r.status_code, 200)
        self.assertFalse(folder.exists())

    async def test_batch_delete_selected_folder_and_file_once(self):
        folder = self.root / "destination" / "Album"
        folder.mkdir(parents=True)
        (folder / "song.txt").write_text("test")
        other = self.root / "destination" / "other.txt"
        other.write_text("test")
        keep = self.root / "destination" / "keep.txt"
        keep.write_text("test")
        with patch.object(storage.aria2, "downloads", AsyncMock(return_value=[])) as downloads_list:
            response = await self.api("POST","/api/storage/delete-batch",json={
                "paths":["destination/Album/song.txt","destination/Album","destination/Album","destination/other.txt"],"recursive":True})
        self.assertEqual(response.status_code,200)
        self.assertCountEqual(response.json()["deleted"],["destination/Album","destination/other.txt"])
        self.assertEqual(response.json()["failed"],[])
        downloads_list.assert_awaited_once()
        self.assertFalse(folder.exists())
        self.assertFalse(other.exists())
        self.assertTrue(keep.exists())

    async def test_batch_delete_refuses_active_selection_and_keeps_all_files(self):
        first = self.root / "destination" / "first.txt"
        second = self.root / "destination" / "second.txt"
        first.write_text("test"); second.write_text("active")
        with patch.object(storage.aria2, "downloads", AsyncMock(return_value=[{"status":"active","files":[{"path":str(second)}]}])):
            response = await self.api("POST","/api/storage/delete-batch",json={"paths":["destination/first.txt","destination/second.txt"],"recursive":True})
            self.assertEqual(response.status_code,400)
            rename = await self.api("PATCH","/api/storage/entries",json={"path":"destination/second.txt","new_name":"renamed.txt"})
            self.assertEqual(rename.status_code,400)
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())
        with patch.object(storage.aria2, "downloads", AsyncMock(return_value=[])):
            rename = await self.api("PATCH","/api/storage/entries",json={"path":"destination/first.txt","new_name":"renamed.txt"})
            self.assertEqual(rename.status_code,200)
        self.assertTrue((first.parent/"renamed.txt").exists())

    async def test_cannot_delete_active_file(self):
        path = self.root / "destination" / "active.dat"
        path.write_text("test")
        with patch.object(storage.aria2, "downloads", AsyncMock(return_value=[{"status":"active","files":[{"path":str(path)}]}])):
            r = await self.api("DELETE", "/api/storage/entries?path=destination&recursive=true")
        self.assertEqual(r.status_code, 400)
        self.assertTrue(path.exists())

    async def test_invalid_destination_and_source(self):
        r = await self.api("POST", "/api/downloads/batch", json={"destination":"missing", "items":[{"source_link":"https://example.com/a"}]})
        self.assertEqual(r.status_code, 400)
        r = await self.api("POST", "/api/downloads/batch", json={"items":[{"source_link":"file:///etc/passwd"}]})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(jobs.list_queue(), [])

    async def test_interrupted_job_not_replayed(self):
        jobs.enqueue_batch("", [{"source_link":"https://example.com/a","filename":"a"}], [])
        job = jobs.claim_job()
        self.assertIsNotNone(job)
        database.init_database()
        self.assertEqual(jobs.list_queue()[0]["state"], "error")
        self.assertIsNone(jobs.claim_job())

    async def test_delayed_link_and_http_methods(self):
        provider = AllDebridProvider()
        with patch.object(provider, "post", AsyncMock(side_effect=[{"delayed":123,"filename":"test.txt"},{"status":2,"link":"https://example.com/file"}])) as post, patch("app.providers.alldebrid.asyncio.sleep", AsyncMock()):
            result = await provider.unlock("https://example.com/source")
            self.assertEqual(result["filename"], "test.txt")
            self.assertEqual(result["link"], "https://example.com/file")
            post.assert_any_await("/v4/link/delayed", {"id":123})
        with patch.object(provider, "request", AsyncMock(return_value={"links":[]})) as request:
            await provider.user_links()
            await provider.user_links(history=True)
            request.assert_any_await("GET", "/v4/user/links")
            request.assert_any_await("GET", "/v4/user/history")

    def test_symlink_deletion_and_safe_names(self):
        target = self.root / "destination" / "file.txt"
        target.write_text("preserve")
        symlink = self.root / "link"
        symlink.symlink_to(target)
        storage_module.storage.delete("link")
        self.assertTrue(target.exists())
        self.assertFalse(symlink.exists())
        self.assertNotIn(safe_name(".."), {".",".."})
