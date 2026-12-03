"""Local circuit-tracing service for a reviewed, network-isolated confidential VM."""

import json
import logging
import math
import os
import resource
import socketserver
import threading
from collections import defaultdict
from http.server import BaseHTTPRequestHandler
from pathlib import Path

# These have to be set before loading Hugging Face or PyTorch.
os.environ.update(
    HF_HUB_OFFLINE="1",
    TRANSFORMERS_OFFLINE="1",
    HF_HUB_DISABLE_TELEMETRY="1",
    DO_NOT_TRACK="1",
    TQDM_DISABLE="1",
    CUDA_VISIBLE_DEVICES="",
)
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
logging.disable(logging.CRITICAL)

MODEL = "google/gemma-2-2b-it"
MODEL_REVISION = "299a8560bedf22ed1c72a8a11e7dce4a7f9f51f8"
TRANSCODERS = "mwhanna/gemma-scope-transcoders@3412e19be8f72d47f8683cb92028a46513222b2b"
SCOPE = "first-three-continuation-tokens"
MAX_INPUT_TOKENS = 96
RUN_LOCK = threading.Lock()


def setup_model():
    import torch
    from circuit_tracer import ReplacementModel

    torch.set_num_threads(4)
    torch.set_num_interop_threads(1)
    model = ReplacementModel.from_pretrained(
        MODEL, TRANSCODERS, backend="transformerlens",
        device=torch.device("cpu"), dtype=torch.bfloat16,
        revision=MODEL_REVISION, local_files_only=True, trust_remote_code=False,
    )
    model.eval()
    return model


def summarize(model, prompt):
    import torch
    from circuit_tracer import attribute
    from circuit_tracer.graph import compute_node_influence

    rendered = model.tokenizer.apply_chat_template(
        [{"role": "user", "content": prompt}], tokenize=False, add_generation_prompt=True,
    )
    tokens = model.ensure_tokenized(rendered)
    if not 0 < tokens.numel() <= MAX_INPUT_TOKENS:
        raise ValueError("Token limit exceeded")

    influences = defaultdict(float)
    for _ in range(3):
        graph = attribute(tokens, model, max_n_logits=1, batch_size=8,
                          max_feature_nodes=48, offload=None, verbose=False)
        token = int(graph.logit_token_ids[0])
        selected = graph.selected_features
        # Weight the only output target by 1 so ranks can be combined across steps.
        weights = torch.zeros(graph.adjacency_matrix.shape[0], device=graph.adjacency_matrix.device)
        weights[-1] = 1.0
        scores = compute_node_influence(graph.adjacency_matrix, weights)[:len(selected)].tolist()
        maximum = max((score for score in scores if math.isfinite(score)), default=0)
        if maximum > 0:
            strongest_per_feature = {}
            for node, score in zip(graph.active_features[selected].tolist(), scores):
                layer, _, feature = node
                if math.isfinite(score) and score > 0:
                    key = (layer, feature)
                    strongest_per_feature[key] = max(strongest_per_feature.get(key, 0), score / maximum)
            for key, score in strongest_per_feature.items():
                influences[key] += score
        del graph
        if token == model.tokenizer.eos_token_id:
            break
        tokens = torch.cat((tokens, tokens.new_tensor([token])))

    top = sorted(influences.items(), key=lambda item: (-item[1], item[0]))[:5]
    features = []
    for (layer, feature), score in top:
        ratio = score / top[0][1]
        band = "high" if ratio >= 0.75 else "medium" if ratio >= 0.4 else "low"
        features.append({"layer": layer, "feature": feature, "relativeInfluence": band})
    return {"model": MODEL, "scope": SCOPE, "features": features}


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(5)
        super().setup()

    def log_message(self, *_args):
        pass

    def reply(self, status, value):
        body = json.dumps(value, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, {"ready": True, "model": MODEL, "scope": SCOPE})
        else:
            self.reply(404, {})

    def do_POST(self):
        if self.path != "/trace":
            self.reply(404, {})
            return
        if not RUN_LOCK.acquire(blocking=False):
            self.reply(429, {})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4096:
                raise ValueError("Request size")
            body = json.loads(self.rfile.read(length))
            if set(body) != {"prompt"} or not isinstance(body["prompt"], str) or not 0 < len(body["prompt"]) <= 512:
                raise ValueError("Invalid prompt")
            result = summarize(self.server.model, body["prompt"])
        except Exception:
            # Do not emit exceptions, input, generated text, or graph objects.
            self.reply(422, {})
            return
        finally:
            RUN_LOCK.release()
        self.reply(200, result)


class TraceServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def handle_error(self, *_args):
        pass


def main():
    path = Path(os.environ["CIRCUIT_TRACING_SOCKET"])
    if not path.is_absolute() or path.exists():
        raise SystemExit("Use an unused absolute Unix socket path.")
    os.umask(0o007)
    model = setup_model()
    # Advertise readiness only after the actual model and attribution engine run.
    summarize(model, "Complete with one word: The sky is")
    with TraceServer(str(path), Handler) as server:
        server.model = model
        try:
            server.serve_forever()
        finally:
            path.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
