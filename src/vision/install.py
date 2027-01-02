"""Explicit opt-in, checksum-pinned downloads. Never invoked by prepare or rendering."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import urllib.request

catalog = json.loads(Path(__file__).with_name("models.json").read_text("utf8"))
parser = argparse.ArgumentParser()
parser.add_argument("model", choices=list(catalog), nargs="+")
parser.add_argument("--directml", action="store_true",
                    help="Install a separate Windows GPU runtime for FP32 RVM and depth.")
parser.add_argument("--dir", type=Path, default=Path(".models/vision"))


def checksum(file):
    with file.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


if __name__ == "__main__":
    args = parser.parse_args()
    if args.directml:
        if sys.platform != "win32" or not {"depth","rvm"}.intersection(args.model):
            parser.error("--directml requires Windows and the RVM or depth model")
        runtime = args.dir / ".depth-runtime"
        subprocess.run([sys.executable, "-m", "venv", "--system-site-packages", runtime], check=True)
        python = runtime / "Scripts/python.exe"
        subprocess.run([python, "-m", "pip", "install", "onnxruntime-directml==1.24.4", "onnx>=1.18,<2"], check=True)
    args.dir.mkdir(exist_ok=True, parents=True)
    for key in dict.fromkeys(args.model):
        entry = catalog[key]
        dest = args.dir / entry["name"]
        if dest.is_file() and checksum(dest) == entry["sha256"]:
            print(f"{key}: verified")
            continue
        with tempfile.NamedTemporaryFile(dir=args.dir, delete=False) as temp:
            name = Path(temp.name)
        try:
            with urllib.request.urlopen(entry["url"], timeout=120) as response, name.open("wb") as f:
                shutil.copyfileobj(response, f)
            if checksum(name) != entry["sha256"]:
                raise ValueError(f"Unexpected SHA256 for {key}")
            os.replace(name, dest)
            print(f"{key}: installed and verified")
        finally:
            name.unlink(missing_ok=True)
