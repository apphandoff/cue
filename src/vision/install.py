"""Explicit opt-in, checksum-pinned downloads. Never invoked by prepare or rendering."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import urllib.request
import venv

catalog = json.loads(Path(__file__).with_name("models.json").read_text("utf8"))
catalog.update(json.loads(Path(__file__).with_name("flow_models.json").read_text("utf8")))
matting = ["rvm","edgesam_encoder","edgesam_decoder","matanyone_e","matanyone_e_source","neuflow"]
parser = argparse.ArgumentParser()
parser.add_argument("model", choices=[*catalog,"matting"], nargs="+")
parser.add_argument("--dir", type=Path, default=Path(".models/vision"))
parser.add_argument("--runtime", action="store_true",
                    help="Prepare a private CPU Python environment for the matting providers.")


def checksum(file):
    with file.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


def install_runtime(root):
    env = root / ".matting-runtime"
    python = env / ("Scripts/python.exe" if os.name=="nt" else "bin/python")
    if not python.exists():
        venv.EnvBuilder(with_pip=True,system_site_packages=True).create(env)
    requirements = Path(__file__).with_name("matting-requirements.txt")
    subprocess.run([python,"-m","pip","install","--disable-pip-version-check","-r",requirements],check=True)


if __name__ == "__main__":
    args = parser.parse_args()
    args.dir.mkdir(exist_ok=True, parents=True)
    requested = [key for name in args.model for key in (matting if name=="matting" else [name])]
    if args.runtime:
        install_runtime(args.dir.resolve())
    for key in dict.fromkeys(requested):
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
