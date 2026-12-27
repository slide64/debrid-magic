import importlib.util
import io
import zipfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import FastAPI

from app.api.routers import browser_downloads, locations, storage
from app.db import database
from app.services import locations as registry, storage as storage_module
from app.core.errors import AppError

class Stream(httpx.AsyncByteStream):
    async def __aiter__(self):
        yield b"test file"

class NewFeatures(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.root = root / "storage"
        self.extra = root / "extra"
        self.root.mkdir(); self.extra.mkdir()
        (self.extra / "Films").mkdir()
        settings = SimpleNamespace(database_path=str(root / "db"), storage_root=str(self.root),
                                   storage_local_root=str(self.extra), storage_mount_root=str(root/"mounts"),
                                   mount_rpc_url="http://mounts:8090", mount_rpc_secret="test")
        for module in (database, registry, storage_module, locations):
            p = patch.object(module, "settings", settings); p.start(); self.addCleanup(p.stop)
        database.init_database()
        app = FastAPI()
        for module in (locations, storage, browser_downloads):
            app.include_router(module.router)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        browser_downloads.tickets.clear()
        browser_downloads.archives.clear()

    async def test_local_alias_and_remove_preserves_data(self):
        res = await self.client.post("/api/locations", json={"label":"Films","source":"extra","path":"Films"})
        id = res.json()["id"]
        virtual = "@" + id
        self.assertEqual(storage_module.storage.resolve(virtual), self.extra/"Films")
        self.assertEqual(storage_module.storage.create_directory(virtual,"test"), virtual+"/test")
        self.assertEqual(storage_module.storage.rename(virtual+"/test","rename"), virtual+"/rename")
        res = await self.client.get("/api/storage",params={"path":virtual})
        self.assertEqual(res.json()["entries"][0]["path"],virtual+"/rename")
        with self.assertRaises(AppError):
            storage_module.storage.delete(virtual,True)
        res = await self.client.patch("/api/locations/"+id,json={"label":"Vidéo"})
        self.assertTrue(res.json()["ok"])
        self.assertEqual(registry.get_location(id)["label"],"Vidéo")
        (self.extra/"Films"/"example.txt").write_text("contenu")
        downloaded = await self.client.get("/api/storage/file",params={"path":virtual+"/example.txt"})
        self.assertEqual(downloaded.content,b"contenu")
        self.assertIn("attachment",downloaded.headers["content-disposition"])
        res = await self.client.delete("/api/locations/"+id)
        self.assertTrue(res.json()["ok"])
        self.assertTrue((self.extra/"Films"/"rename").is_dir())
        with self.assertRaises(AppError):
            storage_module.storage.resolve(virtual)
        self.assertEqual(storage_module.storage.resolve(""),self.root)

    async def test_zimaos_sources_and_cross_disk_links(self):
        data = self.root.parent / "DATA"
        media = self.root.parent / "media"
        data.mkdir(); media.mkdir()
        (data / "AppData").mkdir()
        (data / "Documents").mkdir()
        (media / "SSD").mkdir()
        (media / "SSD" / "Films").mkdir()
        (media / "SSD" / "AppData").mkdir()
        (data / "Media").symlink_to(media / "SSD" / "Films", target_is_directory=True)
        (media / "ZimaOS-HD").symlink_to(data, target_is_directory=True)
        (data / "outside").symlink_to(Path("/etc"), target_is_directory=True)
        registry.settings.storage_zima_data_root = str(data)
        registry.settings.storage_zima_media_root = str(media)
        response = await self.client.get("/api/locations")
        source_ids = [s["id"] for s in response.json()["sources"]]
        self.assertIn("zima_data", source_ids)
        self.assertIn("zima_media", source_ids)
        response = await self.client.get("/api/locations/source/zima_data")
        self.assertEqual(response.json()["folders"], ["Documents", "Media"])
        response = await self.client.get("/api/locations/source/zima_media")
        self.assertEqual(response.json()["folders"], ["SSD", "ZimaOS-HD"])
        result = await self.client.post("/api/locations", json={"label":"Films","source":"zima_data","path":"Media"})
        virtual = "@" + result.json()["id"]
        self.assertEqual(storage_module.storage.resolve(virtual), media / "SSD" / "Films")
        for path in ("AppData", "outside", ""):
            result = await self.client.post("/api/locations",json={"label":"Interdit","source":"zima_data","path":path})
            self.assertEqual(result.status_code,400)
        result = await self.client.post("/api/locations",json={"label":"SSD","source":"zima_media","path":"SSD"})
        virtual = "@" + result.json()["id"]
        result = await self.client.get("/api/storage",params={"path":virtual})
        self.assertEqual([x["name"] for x in result.json()["entries"]], ["Films"])
        with self.assertRaises(AppError):
            storage_module.storage.delete(virtual + "/AppData", True)

    async def test_exact_two_sources_preserve_legacy_paths(self):
        data = self.root.parent / "DATA"
        media = self.root.parent / "media"
        download = media / "Download"
        data.mkdir(); media.mkdir(); download.mkdir()
        (data / "AppData").mkdir()
        (data / "Films").mkdir()
        (download / "Series").mkdir()
        (media / "Outside").mkdir()
        (data / "Link").symlink_to(download / "Series", target_is_directory=True)
        registry.settings.storage_zima_data_root = str(data)
        registry.settings.storage_download_root = str(download)
        result = await self.client.get("/api/locations")
        self.assertEqual([(s["id"],s["label"]) for s in result.json()["sources"]],
                         [("zima_data","/DATA"),("zima_download","/media/Download")])
        self.assertEqual((await self.client.get("/api/locations/source/zima_download")).json()["folders"], ["Series"])
        self.assertEqual((await self.client.get("/api/locations/source/zima_data")).json()["folders"], ["Films","Link"])
        for source,target in (("zima_data",data),("zima_download",download)):
            result = await self.client.post("/api/locations",json={"label":"Racine","source":source,"path":""})
            self.assertEqual(result.status_code,200)
            virtual = "@" + result.json()["id"]
            self.assertEqual(storage_module.storage.resolve(virtual),target)
            with self.assertRaises(AppError):
                storage_module.storage.delete(virtual,True)
        result = await self.client.post("/api/locations",json={"label":"Autre","source":"extra","path":""})
        self.assertEqual(result.status_code,400)
        self.assertEqual(registry.local_path("zima_media","Download/Series",selecting=True),download/"Series")
        with self.assertRaises(AppError):
            registry.local_path("zima_media","Outside",selecting=True)
        self.assertEqual(storage_module.storage.resolve(""),self.root)

    async def test_named_recent_destinations_exclude_legacy(self):
        result = await self.client.post("/api/locations",json={"label":"Films","source":"extra","path":"Films"})
        virtual = "@" + result.json()["id"]
        with database.connect() as db:
            db.execute("INSERT INTO recent_destinations(path,last_used) VALUES (?,?)",(virtual,1))
            for n in range(10):
                folder = self.root / str(n)
                folder.mkdir()
                db.execute("INSERT INTO recent_destinations(path,last_used) VALUES (?,?)",(str(n),n+2))
        response = await self.client.get("/api/storage/recent",params={"named_only":"true"})
        self.assertEqual(response.json()["recent"],[virtual])

    def test_nested_mount_protected_before_recursive_delete(self):
        target = self.root / "folder"
        target.mkdir()
        (target / "volume").mkdir()
        mountinfo = f"31 20 0:40 / {target / 'volume'} rw - nfs server:/share rw"
        with patch.object(Path,"read_text",return_value=mountinfo):
            with self.assertRaisesRegex(AppError,"point de montage"):
                storage_module.storage.delete("folder",True)
        self.assertTrue(target.exists())

    async def test_network_creation_removed_without_deleting_old_config(self):
        id = "b" * 32
        with database.connect() as db:
            db.execute("INSERT INTO storage_locations(id,label,kind) VALUES (?,?,'nfs')",(id,"Ancien NAS"))
        with patch.object(locations, "mount_request", AsyncMock()) as mount:
            for kind in ("nfs","smb"):
                response = await self.client.post("/api/locations",json={"label":"NAS","kind":kind})
                self.assertEqual(response.status_code,400)
            mount.assert_not_awaited()
        response = await self.client.get("/api/locations")
        self.assertTrue(all(loc["kind"] == "local" for loc in response.json()["locations"]))
        self.assertEqual(registry.get_location(id)["label"],"Ancien NAS")

    async def test_reject_outside_local_root(self):
        response = await self.client.post("/api/locations",json={"label":"escape","source":"extra","path":"../"})
        self.assertEqual(response.status_code,400)

    async def test_offline_mount_does_not_fall_back(self):
        id = "a"*32
        with database.connect() as db:
            db.execute("INSERT INTO storage_locations(id,label,kind) VALUES (?,?,'nfs')",(id,"NAS"))
        folder = Path(registry.settings.storage_mount_root)/id
        folder.mkdir(parents=True)
        with self.assertRaises(AppError):
            storage_module.storage.resolve("@"+id)
        self.assertFalse(registry.list_locations()[1]["available"])

    async def test_browser_manifest_and_stream(self):
        with patch.object(browser_downloads.alldebrid,"magnet_files",AsyncMock(return_value=[{"n":"Album","e":[{"n":"é.txt","s":9,"l":"https://example.com/a"}]}])):
            res = await self.client.post("/api/browser-downloads", json={"torrents":["1"]})
        file = res.json()["files"][0]
        self.assertEqual(file["name"],"é.txt")
        self.assertEqual(file["path"],"Album")
        async def open_remote(client,url,headers):
            self.assertEqual(headers["Range"],"bytes=0-8")
            return httpx.Response(206, headers={"content-range":"bytes 0-8/9","content-length":"9"}, stream=Stream())
        with patch.object(browser_downloads.alldebrid,"unlock",AsyncMock(return_value={"link":"https://example.com/direct"})), patch.object(browser_downloads,"open_remote",open_remote):
            res = await self.client.get(file["url"],headers={"Range":"bytes=0-8"})
        self.assertEqual(res.status_code,206)
        self.assertEqual(res.content,b"test file")
        self.assertIn("filename*=UTF-8''%C3%A9.txt",res.headers["content-disposition"])
        self.assertEqual(list(self.root.iterdir()),[])
        self.assertEqual((await self.client.get("/api/browser-downloads/invalid")).status_code,404)

    async def test_browser_torrent_names_partial_paths_and_collisions(self):
        tree = [{"n":"Album","e":[{"n":"A.txt","s":9,"l":"https://example.com/a"},
                 {"n":"Sub","e":[{"n":"B.txt","s":9,"l":"https://example.com/b"}]}]}]
        with patch.object(browser_downloads.alldebrid,"magnet_files",AsyncMock(return_value=tree)):
            res = await self.client.post("/api/browser-downloads", json={"torrents":["1","2"],
                "torrent_names":{"1":"Album","2":"Album","3":"Other"},
                "items":[{"torrent":"3","filename":"CON.txt","source_link":"https://example.com/c",
                          "relative_dir":"Other/../../disc","size":9},
                         {"torrent":"3","filename":"con.TXT","source_link":"https://example.com/d",
                          "relative_dir":"Other/disc","size":9}]})
        self.assertEqual(res.status_code,200)
        files = res.json()["files"]
        self.assertEqual([(f["path"],f["name"]) for f in files],[
            ("Other/disc","_CON.txt"),("Other/disc","_con (2).TXT"),
            ("Album","A.txt"),("Album/Sub","B.txt"),
            ("Album (2)","A.txt"),("Album (2)/Sub","B.txt")])
        self.assertEqual(len({f["token"] for f in files}),6)
        self.assertEqual(files[-1]["size"],9)
        self.assertEqual(len({id(t[0]) for t in browser_downloads.tickets.values()}),1)

    async def test_browser_archive_streams_selected_files_with_zip64(self):
        data = {"torrents":["5"],"torrent_names":{"5":"Mon torrent"}}
        nodes = [{"n":"Mon torrent","e":[{"n":"é.txt","s":9,"l":"https://example.com/a"},
                 {"n":"dossier","e":[{"n":"b.txt","s":9,"l":"https://example.com/b"},
                                  {"n":"c.txt","s":9,"l":"https://example.com/c"}]}]}]
        with patch.object(browser_downloads.alldebrid,"magnet_files",AsyncMock(return_value=nodes)):
            files = (await self.client.post("/api/browser-downloads",json=data)).json()["files"]
        res = await self.client.post("/api/browser-downloads/archive",json={"tokens":[files[0]["token"],files[1]["token"]]})
        self.assertEqual(res.status_code,200)
        archive = res.json()
        self.assertEqual(archive["name"],"Mon torrent.zip")
        self.assertEqual((await self.client.get(archive["url"]+"/status")).json()["state"],"queued")
        async def open_remote(client,url,headers):
            self.assertEqual(headers,{"Accept-Encoding":"identity"})
            return httpx.Response(200,headers={"content-length":"9"},stream=Stream())
        with patch.object(browser_downloads.alldebrid,"unlock",AsyncMock(return_value={"link":"https://example.com/direct"})) as unlock, patch.object(browser_downloads,"open_remote",open_remote):
            result = await self.client.get(archive["url"])
            self.assertEqual(unlock.await_count,2)
        self.assertEqual(result.status_code,200)
        self.assertEqual(result.headers["content-type"],"application/zip")
        self.assertIn("Mon%20torrent.zip",result.headers["content-disposition"])
        with zipfile.ZipFile(io.BytesIO(result.content)) as z:
            self.assertEqual(z.namelist(),["Mon torrent/é.txt","Mon torrent/dossier/b.txt"])
            self.assertIsNone(z.testzip())
            self.assertEqual(z.read(z.namelist()[0]),b"test file")
            self.assertTrue(all(info.compress_type==zipfile.ZIP_STORED and info.extract_version>=45 for info in z.infolist()))
        status = (await self.client.get(archive["url"]+"/status")).json()
        self.assertEqual((status["state"],status["done"],status["bytes"]),("complete",2,18))
        self.assertEqual(list(self.root.iterdir()),[])
        self.assertEqual((await self.client.get(archive["url"])).status_code,409)

    async def test_browser_archive_rejects_invalid_and_mixed_tickets(self):
        first = (await self.client.post("/api/browser-downloads",json={"items":[{"source_link":"https://example.com/a","filename":"a.txt"}]})).json()["files"][0]
        second = (await self.client.post("/api/browser-downloads",json={"items":[{"source_link":"https://example.com/b","filename":"a.txt"}]})).json()["files"][0]
        for tokens,status in [([],422),(["invalid"],404),([first["token"],second["token"]],400)]:
            self.assertEqual((await self.client.post("/api/browser-downloads/archive",json={"tokens":tokens})).status_code,status)

    async def test_browser_archive_failed_file_is_not_marked_complete(self):
        class BrokenStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b"short"
                raise httpx.ReadError("interrupted")
        item = (await self.client.post("/api/browser-downloads",json={"items":[{"source_link":"https://example.com/a","filename":"a.txt"}]})).json()["files"][0]
        url = (await self.client.post("/api/browser-downloads/archive",json={"tokens":[item["token"]]})).json()["url"]
        async def open_remote(client,url,headers):
            return httpx.Response(200,headers={"content-length":"10"},stream=BrokenStream())
        with patch.object(browser_downloads.alldebrid,"unlock",AsyncMock(return_value={"link":"https://example.com/direct"})), patch.object(browser_downloads,"open_remote",open_remote):
            with self.assertRaises(RuntimeError):
                await self.client.get(url)
        status = (await self.client.get(url+"/status")).json()
        self.assertEqual(status["state"],"error")
        self.assertEqual(status["done"],0)
        self.assertTrue(status["error"])

    async def test_archive_yields_chunks_and_cancellation_closes_remote_stream(self):
        chunks = []
        class LargeStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                for i in range(100):
                    chunks.append(i)
                    yield b"x" * 65536
        item = (await self.client.post("/api/browser-downloads",json={"items":[{"source_link":"https://example.com/a","filename":"large.bin"}]})).json()["files"][0]
        url = (await self.client.post("/api/browser-downloads/archive",json={"tokens":[item["token"]]})).json()["url"]
        token = url.rsplit("/",1)[1]
        upstream = httpx.Response(200,headers={"content-length":str(100*65536)},stream=LargeStream())
        with patch.object(browser_downloads.alldebrid,"unlock",AsyncMock(return_value={"link":"https://example.com/direct"})), patch.object(browser_downloads,"open_remote",AsyncMock(return_value=upstream)):
            response = await browser_downloads.download_archive(token)
            iterator = response.body_iterator
            header = await anext(iterator)
            self.assertTrue(header.startswith(b"PK"))  # ZIP local-header, before file contents
            self.assertEqual(chunks,[])
            data = await anext(iterator)
            self.assertEqual(len(data),65536)
            self.assertEqual(chunks,[0])
            await iterator.aclose()
        self.assertTrue(upstream.is_closed)
        self.assertEqual(browser_downloads.archives[token]["state"],"cancelled")

    async def test_browser_missing_filename_resolved_and_sanitized(self):
        with patch.object(browser_downloads.alldebrid,"unlock",AsyncMock(return_value={"link":"https://example.com/direct","filename":"movie.mkv"})):
            result = await self.client.post("/api/browser-downloads",json={"items":[{"source_link":"https://example.com/a"}]})
        self.assertEqual(result.json()["files"][0]["name"],"movie.mkv")

    async def test_private_proxy_address_rejected(self):
        with self.assertRaises(AppError):
            await browser_downloads.public_url("http://127.0.0.1/test")

    async def test_mount_input_validation(self):
        spec = importlib.util.spec_from_file_location("mount_broker",Path(__file__).resolve().parents[1]/"mount-service/server.py")
        module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
        self.assertEqual(module.validate({"kind":"smb","server":"192.168.1.40","share":"Films","username":"user","password":"a,b"})["password"],"a,b")
        for data in ({"kind":"smb","server":"-evil","share":"s"},{"kind":"smb","server":"host","share":"../s"},{"kind":"nfs","server":"host","share":"/../s"},{"kind":"smb","server":"host","share":"s","username":"foo\nbar"}):
            with self.assertRaises(ValueError):
                module.validate(data)
