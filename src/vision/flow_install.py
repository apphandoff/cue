"""Install the reference NeuFlow v2 mixed-data checkpoint for offline preparation.

Run from the project root using py -3.11 src/vision/flow_install.py.
Install the CPU torch wheel separately. No training framework or model hub is used.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
from urllib.request import urlopen


def install(directory: Path, source: Path | None = None) -> Path:
    entry = json.loads(Path(__file__).with_name("flow_models.json").read_text("utf8"))["neuflow"]
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / entry["name"]

    def verified(path):
        with path.open("rb") as f:
            return hashlib.file_digest(f, "sha256").hexdigest() == entry["sha256"]

    if target.is_file() and verified(target):
        return target
    # Verify the temporary file before replacing anything in the model catalog.
    with tempfile.TemporaryDirectory(dir=directory, prefix=".flow-") as temp:
        pending = Path(temp) / target.name
        with (source.open("rb") if source else urlopen(entry["url"], timeout=90)) as fp, pending.open("wb") as out:
            shutil.copyfileobj(fp, out)
        if not verified(pending):
            raise ValueError("NeuFlow checkpoint does not match the pinned SHA-256")
        os.replace(pending, target)
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, default=Path(".models/vision"))
    parser.add_argument("--from-file", type=Path, help="Verify and install a previously downloaded checkpoint")
    args = parser.parse_args()
    print("Verified", install(args.dir, args.from_file))
