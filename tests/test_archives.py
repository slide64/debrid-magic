import ctypes as C
import ctypes.util
import gzip
import io
import os
import struct
import tarfile
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path
from unittest.mock import patch

from app.core.errors import AppError
from app.services import archives


def make_rar(path, name="film.txt", data=b"rar content"):
    """Build a minimal valid RAR4 archive with an original stored file."""
    name = name.encode()
    def header(kind, flags, body):
        raw = struct.pack("<BHH",kind,flags,len(body)+7)+body
        return struct.pack("<H",zlib.crc32(raw)&0xffff)+raw
    main = header(0x73,0,b"\0"*6)
    body = struct.pack("<IIBIIBBHI",len(data),len(data),3,zlib.crc32(data)&0xffffffff,
                       0,20,0x30,len(name),0o100644)+name
    path.write_bytes(b"Rar!\x1a\x07\x00"+main+header(0x74,0x8000,body)+data+header(0x7b,0,b""))


def make_7z(path, name="film.txt", data=b"7z content"):
    """Use installed libarchive's native writer to generate a real 7z."""
    lib = C.CDLL(C.util.find_library("archive"))
    def bind(n, restype, *args):
        f=getattr(lib,n); f.restype=restype; f.argtypes=list(args); return f
    ptr=C.c_void_p
    writer=bind("archive_write_new",ptr)()
    entry=bind("archive_entry_new",ptr)()
    try:
        assert bind("archive_write_set_format_7zip",C.c_int,ptr)(writer)==0
        assert bind("archive_write_open_filename",C.c_int,ptr,C.c_char_p)(writer,os.fsencode(path))==0
        bind("archive_entry_set_pathname",None,ptr,C.c_char_p)(entry,name.encode())
        bind("archive_entry_set_mode",None,ptr,C.c_uint)(entry,0o100644)
        bind("archive_entry_set_size",None,ptr,C.c_int64)(entry,len(data))
        assert bind("archive_write_header",C.c_int,ptr,ptr)(writer,entry)==0
        buffer=C.create_string_buffer(data)
        assert bind("archive_write_data",C.c_ssize_t,ptr,ptr,C.c_size_t)(writer,buffer,len(data))==len(data)
        assert bind("archive_write_close",C.c_int,ptr)(writer)==0
    finally:
        bind("archive_entry_free",None,ptr)(entry)
        bind("archive_write_free",C.c_int,ptr)(writer)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)

    def test_zip_nested_unicode_original_retained(self):
        source=self.root/"film.zip"
        with zipfile.ZipFile(source,"w",compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr("épisodes/film.txt",b"zip content")
        target=self.root/"film"
        archives.extract_archive([source],"zip",target,False)
        self.assertEqual((target/"épisodes/film.txt").read_bytes(),b"zip content")
        self.assertTrue(source.exists())

    def test_real_7z(self):
        source=self.root/"test.7z"; make_7z(source)
        target=self.root/"test"
        archives.extract_archive([source],"7zip",target,False)
        self.assertEqual((target/"film.txt").read_bytes(),b"7z content")
        self.assertTrue(source.exists())

    def test_real_rar4(self):
        source=self.root/"test.rar"; make_rar(source)
        target=self.root/"test"
        archives.extract_archive([source],"rar",target,False)
        self.assertEqual((target/"film.txt").read_bytes(),b"rar content")
        self.assertTrue(source.exists())

    def test_real_split_7z(self):
        source=self.root/"multi.7z"; make_7z(source,data=b"abc"*5000)
        data=source.read_bytes()
        first=self.root/"multi.7z.001"; second=self.root/"multi.7z.002"
        first.write_bytes(data[:len(data)//2]); second.write_bytes(data[len(data)//2:])
        stem,fmt,parts=archives.archive_parts(second)
        self.assertEqual((stem,fmt,parts),("multi","7zip",[first,second]))
        archives.extract_archive(parts,fmt,self.root/"multi",False)
        self.assertEqual((self.root/"multi/film.txt").read_bytes(),b"abc"*5000)

    def test_real_multipart_rar4(self):
        data=b"first part, second part"; name=b"film.txt"
        def header(kind,flags,body):
            raw=struct.pack("<BHH",kind,flags,len(body)+7)+body
            return struct.pack("<H",zlib.crc32(raw)&0xffff)+raw
        paths=[]
        for i,chunk in enumerate([data[:12],data[12:]]):
            main=header(0x73,0x0001|(0x0100 if i==0 else 0),b"\0"*6)
            body=struct.pack("<IIBIIBBHI",len(chunk),len(data),3,zlib.crc32(chunk if i==0 else data)&0xffffffff,
                             0,20,0x30,len(name),0o100644)+name
            path=self.root/f"test.part{i+1}.rar"
            path.write_bytes(b"Rar!\x1a\x07\x00"+main+header(0x74,0x8000|(2 if i==0 else 1),body)+chunk+header(0x7b,1 if i==0 else 0,b""))
            paths.append(path)
        stem,fmt,parts=archives.archive_parts(paths[1])
        self.assertEqual((stem,fmt,parts),("test","rar",paths))
        archives.extract_archive(parts,fmt,self.root/"test",False)
        self.assertEqual((self.root/"test/film.txt").read_bytes(),data)
        self.assertTrue(all(path.exists() for path in paths))

    def test_split_zip(self):
        source=self.root/"multi.zip"
        with zipfile.ZipFile(source,"w",compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr("video.txt",b"1234"*3000)
        data=source.read_bytes()
        first=self.root/"multi.zip.001"; second=self.root/"multi.zip.002"
        first.write_bytes(data[:len(data)//2]); second.write_bytes(data[len(data)//2:])
        stem,fmt,parts=archives.archive_parts(first)
        self.assertEqual((stem,fmt,parts),("multi","zip",[first,second]))
        archives.extract_archive(parts,fmt,self.root/"multi",False)
        self.assertEqual((self.root/"multi/video.txt").read_bytes(),b"1234"*3000)

    def test_tar_gzip_bzip_and_xz(self):
        for suffix,mode in [("gz","w:gz"),("bz2","w:bz2"),("xz","w:xz")]:
            source=self.root/f"archive-{suffix}.tar.{suffix}"
            with tarfile.open(source,mode) as t:
                info=tarfile.TarInfo("folder/file.txt"); info.size=7
                t.addfile(info,io.BytesIO(b"content"))
            target=self.root/f"archive-{suffix}"
            archives.extract_archive([source],"tar",target,False)
            self.assertEqual((target/"folder/file.txt").read_bytes(),b"content")

    def test_raw_gzip(self):
        source=self.root/"file.txt.gz"
        with gzip.open(source,"wb") as f: f.write(b"content")
        target=self.root/"file.txt"
        archives.extract_archive([source],"gzip",target,False)
        self.assertEqual((target/"file.txt").read_bytes(),b"content")
        self.assertTrue(source.exists())

    def test_traversal_absolute_and_windows_paths_refused(self):
        for i,name in enumerate(["../outside","/absolute","C:/outside","folder/../../outside","folder\\..\\outside"]):
            source=self.root/f"malicious{i}.zip"
            with zipfile.ZipFile(source,"w") as z:
                z.writestr("safe.txt",b"first")
                z.writestr(name,b"evil")
            target=self.root/f"output{i}"
            with self.assertRaises(AppError):
                archives.extract_archive([source],"zip",target,False)
            self.assertFalse(target.exists())
            self.assertTrue(source.exists())
        self.assertFalse((self.root/"outside").exists())

    def test_tar_links_and_special_files_refused(self):
        for kind in (tarfile.SYMTYPE,tarfile.LNKTYPE,tarfile.FIFOTYPE):
            source=self.root/"link.tar"
            with tarfile.open(source,"w") as t:
                info=tarfile.TarInfo("link"); info.type=kind; info.linkname="../../etc/passwd"
                t.addfile(info)
            target=self.root/"output"
            with self.assertRaises(AppError):
                archives.extract_archive([source],"tar",target,False)
            self.assertFalse(target.exists())
            self.assertTrue(source.exists())

    def test_existing_destination_never_overwritten(self):
        source=self.root/"source.zip"
        with zipfile.ZipFile(source,"w") as z: z.writestr("file",b"new")
        target=self.root/"output"; target.mkdir(); (target/"file").write_bytes(b"existing")
        with self.assertRaises(AppError):
            archives.extract_archive([source],"zip",target,False)
        self.assertEqual((target/"file").read_bytes(),b"existing")

    def test_corrupted_archive_rolled_back(self):
        source=self.root/"bad.zip"
        with zipfile.ZipFile(source,"w",compression=zipfile.ZIP_STORED) as z: z.writestr("file",b"original-text")
        source.write_bytes(source.read_bytes().replace(b"original-text",b"corrupt--text"))
        with self.assertRaises(AppError):
            archives.extract_archive([source],"zip",self.root/"output",False)
        self.assertFalse((self.root/"output").exists())
        self.assertTrue(source.exists())

    def test_disk_reserve_refuses_extraction(self):
        source=self.root/"data.zip"
        with zipfile.ZipFile(source,"w") as z: z.writestr("file",b"data")
        with patch.object(archives,"RESERVE",10**20):
            with self.assertRaisesRegex(AppError,"Espace disque insuffisant"):
                archives.extract_archive([source],"zip",self.root/"output",False)
        self.assertFalse((self.root/"output").exists())
        self.assertTrue(source.exists())

    def test_missing_split_volume(self):
        source=self.root/"movie.part03.rar"; source.touch()
        with self.assertRaisesRegex(AppError,"volume manque"):
            archives.archive_parts(source)
