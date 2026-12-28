"""Explicit opt-in, checksum-pinned downloads. Never invoked by prepare or rendering."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import urllib.request

catalog = json.loads(Path(__file__).with_name("models.json").read_text("utf8"))
parser = argparse.ArgumentParser()
parser.add_argument("model", choices=list(catalog), nargs="+")
parser.add_argument("--dir", type=Path, default=Path(".models/vision"))
if __name__ == "__main__":
    args = parser.parse_args()
    args.dir.mkdir(exist_ok=True, parents=True)
    for key in args.model:
        entry = catalog[key]
        dest = args.dir / entry["name"]
        if dest.is_file() and hashlib.sha256(dest.read_bytes()).hexdigest() == entry["sha256"]:
            print(f"{key}: verified")
            continue
        with tempfile.NamedTemporaryFile(dir=args.dir, delete=False) as temp:
            name = Path(temp.name)
        try:
            with urllib.request.urlopen(entry["url"], timeout=60) as response, name.open("wb") as f:
                shutil.copyfileobj(response, f)
            if hashlib.sha256(name.read_bytes()).hexdigest() != entry["sha256"]:
                raise ValueError(f"Unexpected SHA256 for {key}")
            os.replace(name, dest)
            print(f"{key}: installed and verified")
        finally:
            name.unlink(missing_ok=True)
