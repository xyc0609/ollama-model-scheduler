import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// Ollama exposes scalar model metadata. For a managed safetensors backend,
// supplement it with bounded, content-addressed text config that Ollama uses.
export function localAttentionLayout(directory, tag) {
  if (tag.details?.format !== "safetensors" || !/^(?:sha256:)?[a-f0-9]{64}$/u.test(tag.digest ?? "")) return;
  const [name, variant = "latest"] = tag.name.split(":");
  const parts = name.split("/");
  if (parts.length > 3 || ![...parts, variant].every(part => /^[a-zA-Z0-9_][\w.-]{0,127}$/u.test(part))) return;
  if (parts.length < 2) parts.unshift("library");
  if (parts.length < 3) parts.unshift("registry.ollama.ai");
  const bound = 384 * 1024;
  function checkedJSON(path, digest) {
    if (statSync(path).size > bound) return;
    const bytes = readFileSync(path);
    if (bytes.length > bound || createHash("sha256").update(bytes).digest("hex") !== digest) return;
    return JSON.parse(bytes.toString("utf8"));
  }
  try {
    const manifest = checkedJSON(join(directory, "manifests", ...parts, variant), tag.digest.replace(/^sha256:/u, ""));
    if (!Array.isArray(manifest?.layers)) return;
    let fullWidth = 0, slidingWidth = 0, linear = 0, window = 0;
    for (const layer of manifest.layers.filter(layer => ["config.json", "draft/config.json"].includes(layer.name))) {
      if (layer.size > bound || !/^sha256:[a-f0-9]{64}$/u.test(layer.digest)) return;
      const value = checkedJSON(join(directory, "blobs", layer.digest.replace(":", "-")), layer.digest.slice(7));
      const config = value?.text_config ?? value;
      const { num_hidden_layers: count, num_key_value_heads: heads, head_dim: dimension } = config ?? {};
      if (![count, heads, dimension].every(value => Number.isInteger(value) && value > 0 && value <= 4096)) return;
      const types = Array.isArray(config.layer_types) && config.layer_types.length === count ? config.layer_types : [];
      const recurrence = types.filter(type => type === "linear_attention").length;
      const boundedWindow = Number.isSafeInteger(config.sliding_window) && config.sliding_window > 0;
      const sliding = boundedWindow ? types.filter(type => type === "sliding_attention").length : 0;
      fullWidth += (count - recurrence - sliding) * heads * dimension * 2;
      slidingWidth += sliding * heads * dimension * 2;
      if (sliding) window = Math.max(window, config.sliding_window);
      linear += recurrence;
    }
    if (fullWidth || slidingWidth) return { fullWidth, slidingWidth, window, linear };
  } catch { /* Cache data is optional. Unknown layout falls back to the API estimate. */ }
}
