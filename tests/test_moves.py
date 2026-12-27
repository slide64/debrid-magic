import asyncio
import errno
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import FastAPI

from app.api.routers import storage as router, locations
from app.db import database
from app.services import storage as service, locations as registry, moves
from app.core.errors import AppError


class MoveTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        self.root, self.data, self.dest = base/"old", base/"DATA", base/"Downloads"
        for path in (self.root,self.data,self.dest):
            path.mkdir()
        settings = SimpleNamespace(database_path=str(base/"db"),storage_root=str(self.root),
                                   storage_zima_data_root=str(self.data),storage_download_root=str(self.dest))
        for module in (database, registry, service, locations):
            p = patch.object(module, "settings", settings)
            p.start(); self.addCleanup(p.stop)
        database.init_database()
        app = FastAPI()
        app.include_router(router.router)
        app.include_router(locations.router)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.a = await self.register("Films","zima_data","")
        self.b = await self.register("Animes","zima_download","")
        self.aria = AsyncMock(return_value=[])
        p = patch.object(router.aria2,"downloads",self.aria)
        p.start(); self.addCleanup(p.stop)
        router.move_status = router.move_task = None

    async def register(self,label,source,path):
        response = await self.client.post("/api/locations",json={"label":label,"source":source,"path":path})
        self.assertEqual(response.status_code,200,response.text)
        return "@"+response.json()["id"]

    async def move(self,paths,dest):
        response = await self.client.post("/api/storage/move-batch",json={"paths":paths,"destination":dest})
        self.assertEqual(response.status_code,202,response.text)
        await asyncio.wait_for(router.move_task,5)
        return (await self.client.get("/api/storage/move-status")).json()["job"]

    async def test_extract_batch_to_chosen_storage(self):
        for name in ("Album","Film"):
            with zipfile.ZipFile(self.data/(name+".zip"),"w") as archive:
                archive.writestr("video.txt",name.encode())
        res = await self.client.post("/api/storage/extract-batch",json={"paths":[self.a+"/Album.zip",self.a+"/Film.zip"],"destination":self.b})
        self.assertEqual(res.status_code,202)
        self.assertEqual(res.json()["job"]["operation"],"extract")
        await asyncio.wait_for(router.move_task,5)
        job = (await self.client.get("/api/storage/move-status")).json()["job"]
        self.assertEqual(job["error"],"")
        self.assertEqual(job["failed"],[])
        self.assertEqual(len(job["moved"]),2)
        for name in ("Album","Film"):
            self.assertEqual((self.dest/name/"video.txt").read_bytes(),name.encode())
            self.assertTrue((self.data/(name+".zip")).exists())

    async def test_extract_same_parent_allows_creation_and_collision_refusal(self):
        source = self.data/"Album.zip"
        with zipfile.ZipFile(source,"w") as archive:
            archive.writestr("video.txt",b"data")
        for attempt in range(2):
            res = await self.client.post("/api/storage/extract-batch",json={"paths":[self.a+"/Album.zip"],"destination":self.a})
            self.assertEqual(res.status_code,202)
            await asyncio.wait_for(router.move_task,5)
            job = (await self.client.get("/api/storage/move-status")).json()["job"]
            if attempt == 0:
                self.assertEqual(job["error"],"")
                self.assertEqual(job["failed"],[])
            else:
                self.assertIn("déjà",job["error"])
        self.assertEqual((self.data/"Album/video.txt").read_bytes(),b"data")
        self.assertTrue(source.exists())

    async def test_active_archive_not_extracted(self):
        source = self.data/"active.zip"
        with zipfile.ZipFile(source,"w") as archive: archive.writestr("video.txt",b"data")
        self.aria.return_value = [{"status":"active","files":[{"path":str(source)}]}]
        res = await self.client.post("/api/storage/extract-batch",json={"paths":[self.a+"/active.zip"],"destination":self.b})
        self.assertEqual(res.status_code,202)
        await asyncio.wait_for(router.move_task,5)
        job = (await self.client.get("/api/storage/move-status")).json()["job"]
        self.assertIn("téléchargement",job["error"])
        self.assertFalse((self.dest/"active").exists())
        self.assertTrue(source.exists())

    async def test_extraction_rejects_non_archive_and_legacy_destination(self):
        source = self.data/"file.txt"; source.write_text("test")
        for dest in (self.b,""):
            res = await self.client.post("/api/storage/extract-batch",json={"paths":[self.a+"/file.txt"],"destination":dest})
            self.assertEqual(res.status_code,202)
            await asyncio.wait_for(router.move_task,5)
            job = (await self.client.get("/api/storage/move-status")).json()["job"]
            self.assertTrue(job["error"])
        self.assertTrue(source.exists())

    async def test_file_and_folder_batch_deduplicates_children(self):
        (self.data/"Album").mkdir()
        (self.data/"Album/a").write_bytes(b"album")
        (self.data/"film.mkv").write_bytes(b"film")
        job = await self.move([self.a+"/Album/a",self.a+"/Album",self.a+"/film.mkv"],self.b)
        self.assertEqual(job["error"],"")
        self.assertEqual(job["failed"],[])
        self.assertEqual(len(job["moved"]),2)
        self.assertEqual((self.dest/"Album/a").read_bytes(),b"album")
        self.assertEqual((self.dest/"film.mkv").read_bytes(),b"film")
        self.assertFalse((self.data/"Album").exists())

    async def test_create_destination_then_move_in_same_storage(self):
        (self.data/"film.mkv").write_bytes(b"film")
        created = await self.client.post("/api/storage/directories", data={"parent":self.a,"name":"Nouveau dossier"})
        self.assertEqual(created.status_code,200,created.text)
        dest = created.json()["path"]
        self.assertEqual(dest,self.a+"/Nouveau dossier")
        job = await self.move([self.a+"/film.mkv"],dest)
        self.assertEqual(job["error"],"")
        self.assertEqual(job["failed"],[])
        self.assertEqual((self.data/"Nouveau dossier/film.mkv").read_bytes(),b"film")
        self.assertFalse((self.data/"film.mkv").exists())

    async def test_collision_preflights_whole_batch(self):
        (self.data/"a").write_text("a")
        (self.data/"b").write_text("b")
        (self.dest/"b").write_text("old")
        job = await self.move([self.a+"/a",self.a+"/b"],self.b)
        self.assertIn("déjà",job["error"])
        self.assertFalse((self.dest/"a").exists())
        self.assertEqual((self.dest/"b").read_text(),"old")
        self.assertTrue((self.data/"a").exists())

    async def test_same_root_and_inside_source_rejected(self):
        (self.data/"Album/sub").mkdir(parents=True)
        for dest in (self.a,self.a+"/Album/sub"):
            job = await self.move([self.a+"/Album"],dest)
            self.assertTrue(job["error"])
            self.assertTrue((self.data/"Album/sub").exists())

    async def test_nested_registered_root_protected(self):
        (self.data/"Album/sub").mkdir(parents=True)
        await self.register("Sous-dossier","zima_data","Album/sub")
        job = await self.move([self.a+"/Album"],self.b)
        self.assertIn("stockage nommé",job["error"])
        self.assertTrue((self.data/"Album/sub").exists())

    async def test_active_file_protected(self):
        source = self.data/"film"
        source.write_text("active")
        self.aria.return_value = [{"status":"active","files":[{"path":str(source)}]}]
        job = await self.move([self.a+"/film"],self.b)
        self.assertIn("téléchargement",job["error"])
        self.assertTrue(source.exists())

    async def test_symlinks_and_system_data_refused(self):
        (self.data/"Album/AppData").mkdir(parents=True)
        (self.data/"link").symlink_to(self.dest)
        for path in (self.a+"/link",self.a):
            job = await self.move([path],self.b)
            self.assertTrue(job["error"])
        job = await self.move([self.a+"/Album"],self.b)
        self.assertIn("protégées",job["failed"][0]["error"])
        self.assertTrue((self.data/"Album/AppData").exists())
        self.assertFalse((self.dest/"Album").exists())

    async def test_cross_device_copy_failure_keeps_original(self):
        source = self.data/"file"
        source.write_bytes(b"source")
        real_rename = moves.rename_noreplace
        def cross_device_first(src, dst):
            if src == source:
                raise OSError(errno.EXDEV,"cross-device")
            return real_rename(src,dst)
        with patch.object(moves,"rename_noreplace",side_effect=cross_device_first), patch.object(moves,"copy_file",side_effect=OSError(errno.ENOSPC,"no space")):
            job = await self.move([self.a+"/file"],self.b)
        self.assertTrue(job["failed"])
        self.assertEqual(source.read_bytes(),b"source")
        self.assertEqual(list(self.dest.iterdir()),[])

    async def test_einval_rename_fallback_moves_films_to_new_directory(self):
        # Reproduce the user's batch: renameat2 returns EINVAL for every file.
        created = await self.client.post("/api/storage/directories",data={"parent":self.b,"name":"Benny Hill"})
        dest = created.json()["path"]
        sources = []
        for n in range(1,61):
            name = f"Benny Hill {n:02}.mkv"
            (self.data/name).write_bytes(f"video-{n}".encode())
            sources.append(self.a+"/"+name)
        with patch.object(moves,"rename_noreplace",side_effect=OSError(errno.EINVAL,"Invalid argument")):
            job = await self.move(sources,dest)
        self.assertEqual(job["error"],"")
        self.assertEqual(job["failed"],[])
        self.assertEqual(len(job["moved"]),60)
        self.assertEqual((self.dest/"Benny Hill/Benny Hill 60.mkv").read_bytes(),b"video-60")
        self.assertEqual(list(self.data.iterdir()),[])

    async def test_no_rename_no_hardlinks_fallback_file_and_folder(self):
        (self.data/"Album/sub").mkdir(parents=True)
        (self.data/"Album/sub/file").write_bytes(b"album")
        (self.data/"video").write_bytes(b"video")
        with patch.object(moves,"rename_noreplace",side_effect=OSError(errno.EINVAL,"unsupported")), patch.object(os,"link",side_effect=OSError(errno.EOPNOTSUPP,"unsupported")):
            job = await self.move([self.a+"/Album",self.a+"/video"],self.b)
        self.assertEqual(job["failed"],[])
        self.assertEqual(job["error"],"")
        self.assertEqual((self.dest/"Album/sub/file").read_bytes(),b"album")
        self.assertEqual((self.dest/"video").read_bytes(),b"video")
        self.assertEqual(list(self.data.iterdir()),[])

    async def test_no_rename_no_hardlinks_copy_failure_no_data_loss(self):
        source = self.data/"file"
        source.write_bytes(b"source")
        def broken_copy(reader, writer, **kwargs):
            writer.write(b"partial")
            raise OSError(errno.ENOSPC,"no space")
        with patch.object(moves,"rename_noreplace",side_effect=OSError(errno.EINVAL,"unsupported")), patch.object(os,"link",side_effect=OSError(errno.EOPNOTSUPP,"unsupported")), patch.object(moves.shutil,"copyfileobj",side_effect=broken_copy):
            job = await self.move([self.a+"/file"],self.b)
        self.assertTrue(job["failed"])
        self.assertEqual(source.read_bytes(),b"source")
        self.assertEqual(list(self.dest.iterdir()),[])

    async def test_no_rename_no_hardlinks_collision_preserves_both(self):
        source, target = self.data/"file", self.dest/"file"
        source.write_bytes(b"source")
        target.write_bytes(b"existing")
        with patch.object(moves,"rename_noreplace",side_effect=OSError(errno.EINVAL,"unsupported")), patch.object(os,"link",side_effect=OSError(errno.EOPNOTSUPP,"unsupported")):
            with self.assertRaisesRegex(AppError,"déjà"):
                moves.move_entry(source,target,True)
        self.assertEqual(source.read_bytes(),b"source")
        self.assertEqual(target.read_bytes(),b"existing")

    async def test_cross_device_then_destination_rename_unsupported(self):
        source, target = self.data/"file", self.dest/"file"
        source.write_bytes(b"source")
        def rename(src,dst):
            raise OSError(errno.EXDEV if src == source else errno.EINVAL,"unsupported")
        with patch.object(moves,"rename_noreplace",side_effect=rename), patch.object(os,"link",side_effect=OSError(errno.EXDEV,"cross-device")):
            await asyncio.to_thread(moves.move_entry,source,target,True)
        self.assertFalse(source.exists())
        self.assertEqual(target.read_bytes(),b"source")
        self.assertEqual(list(self.dest.iterdir()),[target])

    async def test_unsupported_directory_fsync_uses_filesystem_flush(self):
        real_fsync = os.fsync
        def fsync(fd):
            import stat
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError(errno.EINVAL,"directory fsync unsupported")
            return real_fsync(fd)
        source,target = self.data/"file",self.dest/"file"
        source.write_bytes(b"source")
        with patch.object(moves,"rename_noreplace",side_effect=OSError(errno.EINVAL,"unsupported")), patch.object(os,"link",side_effect=OSError(errno.EOPNOTSUPP,"unsupported")), patch.object(os,"fsync",side_effect=fsync):
            await asyncio.to_thread(moves.move_entry,source,target,True)
        self.assertFalse(source.exists())
        self.assertEqual(target.read_bytes(),b"source")

    async def test_source_change_during_fallback_prevents_deletion(self):
        source,target = self.data/"file",self.dest/"file"
        source.write_bytes(b"source")
        real_copy = moves.shutil.copyfileobj
        def changed(reader,writer,**kwargs):
            real_copy(reader,writer,**kwargs)
            with source.open("ab") as f:
                f.write(b"changed")
        with patch.object(moves,"rename_noreplace",side_effect=OSError(errno.EINVAL,"unsupported")), patch.object(os,"link",side_effect=OSError(errno.EOPNOTSUPP,"unsupported")), patch.object(moves.shutil,"copyfileobj",side_effect=changed):
            job = await self.move([self.a+"/file"],self.b)
        self.assertIn("changé",job["failed"][0]["error"])
        self.assertEqual(source.read_bytes(),b"sourcechanged")
        self.assertFalse(target.exists())

    async def test_cross_device_real_filesystems(self):
        if not Path("/dev/shm").is_dir() or self.data.stat().st_dev == Path("/dev/shm").stat().st_dev:
            self.skipTest("No second writable filesystem")
        source = self.data/"album"
        source.mkdir(); (source/"video").write_bytes(b"content")
        with tempfile.TemporaryDirectory(dir="/dev/shm") as other:
            target = Path(other)/"album"
            await asyncio.to_thread(moves.move_entry,source,target,True)
            self.assertEqual((target/"video").read_bytes(),b"content")
            self.assertFalse(source.exists())
            self.assertEqual(list(Path(other).iterdir()),[target])

    async def test_race_collision_does_not_overwrite(self):
        source = self.data/"file"
        source.write_text("source")
        target = self.dest/"file"
        target.write_text("old")
        with self.assertRaises(AppError):
            moves.rename_noreplace(source,target)
        self.assertEqual(target.read_text(),"old")
        self.assertEqual(source.read_text(),"source")

    async def test_mount_protected(self):
        (self.data/"Album/volume").mkdir(parents=True)
        mountinfo = f"31 20 0:40 / {self.data/'Album/volume'} rw - ext4 /dev/x rw"
        with patch.object(Path,"read_text",return_value=mountinfo):
            job = await self.move([self.a+"/Album"],self.b)
        self.assertIn("point de montage",job["error"])
        self.assertTrue((self.data/"Album/volume").exists())
