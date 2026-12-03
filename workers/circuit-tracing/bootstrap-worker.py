import os
import subprocess
import sys
from pathlib import Path

root = Path("/trace-installed")
ready = root / "ready"
if ready.exists():
    raise SystemExit(0)
if not os.environ.get("HF_TOKEN"):
    raise SystemExit(0)
subprocess.run([sys.executable, "-m", "venv", str(root / "venv")], check=True)
python = root / "venv/bin/python"
subprocess.run([python, "-m", "pip", "install", "--no-cache-dir", "--index-url",
                "https://download.pytorch.org/whl/cpu", "torch==2.9.1"], check=True)
subprocess.run([python, "-m", "pip", "install", "--no-cache-dir", "/release/upstream-source.tar.gz"], check=True)
subprocess.run([python, "-c", """
from huggingface_hub import snapshot_download
entries = (
    ('google/gemma-2-2b-it', '299a8560bedf22ed1c72a8a11e7dce4a7f9f51f8', ['*.json', '*.safetensors', '*.model']),
    ('mwhanna/gemma-scope-transcoders','3412e19be8f72d47f8683cb92028a46513222b2b',['*.yaml', '*.safetensors']),
)
for repo, revision, patterns in entries:
    snapshot_download(repo, revision=revision, allow_patterns=patterns, max_workers=4)
"""], check=True)
ready.touch()
