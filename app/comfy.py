"""Thin client for the ComfyUI HTTP API."""
import io
import threading

import time

import requests


class ComfyError(Exception):
    pass


class Comfy:
    def __init__(self, url):
        self.set_url(url)
        self._info = None
        self._lock = threading.Lock()

    def set_url(self, url):
        self.url = (url or "").rstrip("/")
        self._info = None

    @property
    def ws_url(self):
        return self.url.replace("https://", "wss://").replace("http://", "ws://") + "/ws"

    # -- transport ----------------------------------------------------
    def _get(self, path, timeout=30, **params):
        try:
            r = requests.get(self.url + path, params=params, timeout=timeout)
        except requests.RequestException as e:
            raise ComfyError(f"ComfyUI is not reachable at {self.url} ({e.__class__.__name__})") from e
        if r.status_code >= 400:
            raise ComfyError(f"ComfyUI {path} -> HTTP {r.status_code}")
        return r

    def _post(self, path, timeout=60, **kw):
        try:
            return requests.post(self.url + path, timeout=timeout, **kw)
        except requests.RequestException as e:
            raise ComfyError(f"ComfyUI is not reachable at {self.url} ({e.__class__.__name__})") from e

    # -- node catalogue -----------------------------------------------
    def object_info(self, refresh=False):
        with self._lock:
            if self._info is None or refresh:
                self._info = self._get("/object_info", timeout=60).json()
            return self._info

    def has(self, node):
        return node in self.object_info()

    def inputs(self, node):
        """name -> spec for required + optional inputs."""
        info = self.object_info().get(node)
        if not info:
            return {}
        out = {}
        for sect in ("required", "optional"):
            for k, v in (info.get("input", {}).get(sect) or {}).items():
                out[k] = (sect, v)
        return out

    def outputs(self, node):
        return (self.object_info().get(node) or {}).get("output") or []

    @staticmethod
    def spec_options(spec):
        """Combo options from either the classic or the newer COMBO spec format."""
        if not spec:
            return None
        if isinstance(spec[0], list):
            return spec[0]
        if spec[0] == "COMBO" and len(spec) > 1 and isinstance(spec[1], dict):
            return spec[1].get("options")
        return None

    def options(self, node, name):
        spec = self.inputs(node).get(name)
        return list(self.spec_options(spec[1]) or []) if spec else []

    def first(self, candidates):
        for c in candidates or []:
            if self.has(c):
                return c
        return None

    # -- actions --------------------------------------------------------
    def upload_image(self, img, name, subfolder="UnstableAI"):
        buf = io.BytesIO()
        img.save(buf, "PNG", compress_level=1)
        r = self._post("/upload/image", files={"image": (name, buf.getvalue(), "image/png")},
                       data={"subfolder": subfolder, "overwrite": "true", "type": "input"})
        if r.status_code >= 400:
            raise ComfyError(f"ComfyUI rejected the image upload (HTTP {r.status_code})")
        j = r.json()
        sub = j.get("subfolder") or ""
        return f"{sub}/{j['name']}" if sub else j["name"]

    def queue(self, graph, client_id, extra_data=None):
        body = {"prompt": graph, "client_id": client_id}
        if extra_data:
            body["extra_data"] = extra_data     # e.g. preview_method; older ComfyUI versions ignore unknown keys
        r = self._post("/prompt", json=body)
        try:
            j = r.json()
        except ValueError:
            raise ComfyError(f"ComfyUI /prompt -> HTTP {r.status_code}") from None
        if r.status_code >= 400 or "prompt_id" not in j:
            raise ComfyError(self._format_error(j, graph))
        return j["prompt_id"]

    @staticmethod
    def _format_error(j, graph):
        parts = []
        err = j.get("error")
        if isinstance(err, dict):
            parts.append(err.get("message", "ComfyUI rejected the workflow"))
        elif err:
            parts.append(str(err))
        for nid, ne in (j.get("node_errors") or {}).items():
            cls = ne.get("class_type") or graph.get(nid, {}).get("class_type", nid)
            for e in ne.get("errors", []):
                parts.append(f"{cls}: {e.get('message', '')} {e.get('details', '')}".strip())
        return " | ".join(parts) or "ComfyUI rejected the workflow"

    def save_userdata(self, path, data):
        """Save a file into ComfyUI's user folder (e.g. workflows/x.json shows up in its Workflows panel)."""
        from urllib.parse import quote
        q = quote(path, safe="")
        for prefix in ("/api/userdata/", "/userdata/"):
            r = self._post(prefix + q, params={"overwrite": "true", "full_info": "true"}, data=data,
                           headers={"Content-Type": "application/json"})
            if r.status_code < 400:
                return True
            if r.status_code != 404:
                raise ComfyError(f"ComfyUI refused to save the workflow (HTTP {r.status_code}).")
        raise ComfyError("This ComfyUI version has no user-data API.")

    def history(self, pid):
        return self._get(f"/history/{pid}").json().get(pid)

    def view(self, filename, subfolder="", type="output"):
        return self._get("/view", filename=filename, subfolder=subfolder, type=type, timeout=120).content

    def interrupt(self, pid=None):
        try:
            self._post("/interrupt", json={}, timeout=5)
            if pid:
                self._post("/queue", json={"delete": [pid]}, timeout=5)
        except ComfyError:
            pass

    def stats(self):
        return self._get("/system_stats", timeout=4).json()

    # -- VRAM -------------------------------------------------------------
    def vram_used_mb(self):
        """(used, total) VRAM of the first GPU in MB, or (None, None)."""
        try:
            devs = self.stats().get("devices") or []
        except (ComfyError, ValueError):
            return None, None
        gpu = next((d for d in devs if d.get("vram_total")), None)
        if not gpu:
            return None, None
        return (gpu["vram_total"] - gpu.get("vram_free", 0)) / 1048576, gpu["vram_total"] / 1048576

    def _busy(self):
        try:
            q = self._get("/queue", timeout=5).json()
            return bool(q.get("queue_running") or q.get("queue_pending"))
        except (ComfyError, ValueError):
            return False

    def _wake_worker(self):
        """ComfyUI applies the /free flags in its prompt worker loop; a tiny prompt makes sure the loop runs
        (and its garbage collection + cache emptying happen) right now."""
        if not (self.has("EmptyImage") and self.has("PreviewImage")):
            return
        g = {"1": {"class_type": "EmptyImage", "inputs": {"width": 8, "height": 8, "batch_size": 1, "color": 0}},
             "2": {"class_type": "PreviewImage", "inputs": {"images": ["1", 0]}}}
        try:
            pid = self.queue(g, "unstableai-free")
        except ComfyError:
            return
        t0 = time.time()
        while time.time() - t0 < 20:
            h = self.history(pid)
            if h and (h.get("outputs") or (h.get("status") or {}).get("completed")):
                return
            time.sleep(0.25)

    def unload_models(self):
        """Move ComfyUI's loaded models out of VRAM (to RAM, where its cache keeps them), without clearing
        the cache. Used when the next prompt needs other models, so they get the whole GPU."""
        try:
            self._post("/free", json={"unload_models": True}, timeout=15)
            self._wake_worker()          # the flag is applied when ComfyUI's worker finishes a prompt
        except ComfyError:
            pass

    def free_vram(self, attempts=3):
        """Unload every model and free memory, then check with /system_stats that VRAM actually went down;
        repeat (with a worker wake-up) when it did not. Returns a report dict."""
        if self._busy():
            raise ComfyError("ComfyUI is busy – wait for the queue to finish (or cancel) and try again.")
        before, total = self.vram_used_mb()
        last, n = before, 0
        for n in range(1, attempts + 1):
            self._post("/free", json={"unload_models": True, "free_memory": True}, timeout=15)
            time.sleep(0.6)
            self._wake_worker()
            self._post("/free", json={"unload_models": True, "free_memory": True}, timeout=15)
            # wait for the numbers to settle
            for _ in range(8):
                time.sleep(0.5)
                cur, _t = self.vram_used_mb()
                if cur is None or last is None or cur < last - 16:
                    break
            cur, _t = self.vram_used_mb()
            if cur is None or before is None:
                break
            dropped = last - cur
            last = cur
            if cur < 900 or (n > 1 and dropped < 64):     # about empty, or another round did not help any more
                break
        return {"before_mb": None if before is None else round(before), "after_mb": None if last is None else round(last),
                "total_mb": None if total is None else round(total), "attempts": n}

    def rescan_models(self):
        """Make ComfyUI read its model folders again: /models/<folder> lists each folder through
        folder_paths.get_filename_list, which refreshes ComfyUI's cached file lists (also for
        extra_model_paths). The node list is re-read afterwards. Returns the folders scanned."""
        try:
            folders = self._get("/models", timeout=10).json()
        except (ComfyError, ValueError):
            folders = []
        if not isinstance(folders, list):
            folders = []
        done = []
        for f in folders:
            try:
                self._get(f"/models/{f}", timeout=60)
                done.append(f)
            except ComfyError:
                pass
        self.object_info(refresh=True)
        return done

    def list_folder(self, folder):
        """Files ComfyUI sees in one model folder (models/<folder> and extra_model_paths), via /models/<folder>."""
        try:
            r = self._get(f"/models/{folder}", timeout=30).json()
            return [x for x in r if isinstance(x, str)] if isinstance(r, list) else []
        except (ComfyError, ValueError):
            return []

    def files_for(self, folders, input_names):
        """Union of: the folder listings, and every node input with one of these names whose options are
        model files - so IP-Adapters show up whichever node pack loads them."""
        seen = []
        for f in folders:
            for x in self.list_folder(f):
                if x not in seen:
                    seen.append(x)
        try:
            info = self.object_info()
        except ComfyError:
            info = {}
        for node in info.values():
            for sect in ("required", "optional"):
                for name, spec in ((node.get("input") or {}).get(sect) or {}).items():
                    if name not in input_names:
                        continue
                    for x in self.spec_options(spec) or []:
                        if isinstance(x, str) and x.lower().endswith((".safetensors", ".bin", ".pth", ".pt", ".ckpt")) and x not in seen:
                            seen.append(x)
        return sorted(seen, key=str.lower)
