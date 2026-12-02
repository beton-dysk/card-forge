#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml>=6"]
# ///
"""labcheck: static validation, service map and risk analysis for lab repositories.

This file is intentionally self-contained (stdlib + PyYAML). Project repositories
vendor it into `.github/lab/labcheck.py` so their CI can run it without access to
the stacks repository. Keep it free of imports from the rest of the plugin.

Usage:
  labcheck.py validate [--all | --changed [BASE] | --files F...] [--ci] [--json]
  labcheck.py map [--format md|json]
  labcheck.py risk --base REF --head REF [--json]
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
from dataclasses import asdict, dataclass
from pathlib import Path

import yaml

LABCHECK_VERSION = "1.0.1"

COMPOSE_RE = re.compile(r"(^|/)(docker-)?compose([.-][\w.-]+)?\.ya?ml$")
ENV_FILE_RE = re.compile(r"(^|/)\.env(\.local)?$")
VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)")
BARE_VAR_RE = re.compile(r"(?<!\$)\$(?![{$])[A-Za-z_]")
SHELLCHECK_RE = re.compile(r"^(?P<file>.+?):(?P<line>\d+):(?P<col>\d+): (?P<sev>\w+): (?P<msg>.*)$")
TEMPLATE_RE = re.compile(r"\{\{.*?\}\}")

HIGH_RISK_REASONS = {
    "protected", "service-removed", "route-change", "volume-change",
    "privilege", "ports", "large-diff",
}

DEFAULT_CONFIG: dict = {
    "kind": "project",
    "app": "",
    "domain": "osabosa.pl",
    "tailnet": "taild79f3.ts.net",
    "protected": [],
    "validate": {"waivers": [], "executables": []},
    "risk": {"max_lines": 400},
    "smoke": {"urls": [], "paths": ["/"], "settle": 60},
    "preview": {"enabled": False},
    "graph": {"mode": "auto"},
    "test": {"cmd": ""},
}


# --------------------------------------------------------------------------- helpers

@dataclass
class Finding:
    severity: str  # error | warning | waived
    rule: str
    path: str
    line: int
    message: str

    def render(self) -> str:
        loc = f"{self.path}:{self.line}" if self.line else self.path
        return f"{self.severity.upper():7} {loc}  [{self.rule}] {self.message}"


def run(cmd: list[str], cwd: Path | None = None, env: dict | None = None,
        check: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=cwd, env=env, check=check, capture_output=True,
                          text=True, encoding="utf-8", errors="replace")


def git(root: Path, *args: str) -> str:
    res = run(["git", "-C", str(root), *args])
    if res.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {res.stderr.strip()}")
    return res.stdout


def repo_root(start: Path) -> Path:
    out = run(["git", "-C", str(start), "rev-parse", "--show-toplevel"])
    if out.returncode != 0:
        raise SystemExit(f"labcheck: {start} is not inside a git repository")
    return Path(out.stdout.strip())


def deep_merge(base: dict, extra: dict) -> dict:
    merged = dict(base)
    for key, value in extra.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = deep_merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def load_config(root: Path) -> dict:
    cfg_path = root / "lab.toml"
    cfg = dict(DEFAULT_CONFIG)
    if cfg_path.exists():
        with cfg_path.open("rb") as fh:
            cfg = deep_merge(cfg, tomllib.load(fh))
    if not cfg.get("app"):
        cfg["app"] = main_repo_name(root)
    return cfg


def main_repo_name(root: Path) -> str:
    """Repository name, also when `root` is a linked worktree (whose folder name differs)."""
    res = run(["git", "-C", str(root), "remote", "get-url", "origin"])
    m = re.search(r"/([^/]+?)(?:\.git)?$", res.stdout.strip()) if res.returncode == 0 else None
    if m:
        return m.group(1)
    res = run(["git", "-C", str(root), "rev-parse", "--path-format=absolute", "--git-common-dir"])
    common = Path(res.stdout.strip()) if res.returncode == 0 else None
    if common is not None and common.name == ".git":
        return common.parent.name
    return root.name


def glob_to_regex(pattern: str) -> re.Pattern:
    """Translate a gitignore-like glob (supports **) into a regex."""
    i, out = 0, ""
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out += "(?:.*/)?"
            i += 3
        elif pattern.startswith("**", i):
            out += ".*"
            i += 2
        elif pattern[i] == "*":
            out += "[^/]*"
            i += 1
        elif pattern[i] == "?":
            out += "[^/]"
            i += 1
        else:
            out += re.escape(pattern[i])
            i += 1
    return re.compile(f"^{out}$")


def matches_any(path: str, patterns: list[str]) -> list[str]:
    return [p for p in patterns if glob_to_regex(p).match(path)]


class _TolerantLoader(yaml.SafeLoader):
    """SafeLoader that accepts compose-specific tags such as !reset / !override."""


def _construct_any(loader, _suffix, node):
    if isinstance(node, yaml.MappingNode):
        return loader.construct_mapping(node, deep=True)
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_scalar(node)


_TolerantLoader.add_multi_constructor("!", _construct_any)


def load_yaml(text: str):
    return yaml.load(text, Loader=_TolerantLoader)  # noqa: S506 - SafeLoader subclass


def labels_of(service: dict) -> dict[str, str]:
    labels = service.get("labels") or {}
    if isinstance(labels, list):
        out: dict[str, str] = {}
        for item in labels:
            if isinstance(item, str):
                key, _, value = item.partition("=")
                out[key.strip()] = value.strip()
        return out
    if isinstance(labels, dict):
        return {str(k): "" if v is None else str(v) for k, v in labels.items()}
    return {}


def service_networks(service: dict) -> list[str]:
    nets = service.get("networks") or []
    if isinstance(nets, dict):
        return list(nets.keys())
    return [str(n) for n in nets]


def bind_sources(service: dict) -> list[str]:
    sources = []
    for vol in service.get("volumes") or []:
        if isinstance(vol, str):
            src = vol.split(":", 1)[0]
            if src.startswith(("/", ".", "~", "$")):
                sources.append(src)
        elif isinstance(vol, dict) and vol.get("type", "bind") == "bind" and vol.get("source"):
            sources.append(str(vol["source"]))
    return sources


def routers_of(labels: dict[str, str]) -> dict[str, dict]:
    routers: dict[str, dict] = {}
    for key, value in labels.items():
        m = re.match(r"traefik\.http\.routers\.([^.]+)\.(rule|entrypoints|service|middlewares)$", key)
        if m:
            routers.setdefault(m.group(1), {})[m.group(2)] = value
    return routers


def line_of(text: str, needle: str) -> int:
    for idx, line in enumerate(text.splitlines(), start=1):
        if needle in line:
            return idx
    return 0


def tracked_files(root: Path) -> list[str]:
    return [f for f in git(root, "ls-files", "-z").split("\0") if f]


# --------------------------------------------------------------------------- validate

def check_compose(root: Path, rel: str, cfg: dict) -> list[Finding]:
    findings: list[Finding] = []
    text = (root / rel).read_text(encoding="utf-8", errors="replace")
    try:
        doc = load_yaml(text) or {}
    except yaml.YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        return [Finding("error", "yaml", rel, (mark.line + 1) if mark else 0, f"invalid YAML: {exc}")]
    if not isinstance(doc, dict):
        return [Finding("error", "yaml", rel, 0, "top level must be a mapping")]

    if "version" in doc:
        findings.append(Finding("warning", "version-key", rel, line_of(text, "version:"),
                                "top-level 'version' is obsolete in Compose v2; remove it"))

    for idx, raw in enumerate(text.splitlines(), start=1):
        stripped = raw.strip()
        if stripped.startswith("#"):
            continue
        if BARE_VAR_RE.search(raw):
            findings.append(Finding("error", "env-syntax", rel, idx,
                                    "use ${VAR} syntax for variables (or $$ for a literal $)"))
        for literal in (cfg.get("domain"), cfg.get("tailnet")):
            if literal and literal in raw:
                findings.append(Finding("error", "hardcoded-domain", rel, idx,
                                        f"'{literal}' is hardcoded; use ${{DOMAIN}} / ${{TAIL_ID}}"))

    top_networks = doc.get("networks") or {}
    services = doc.get("services") or {}
    uses_infra = False
    for name, svc in services.items():
        if not isinstance(svc, dict):
            continue
        svc_line = line_of(text, f"{name}:")
        if svc.get("ports"):
            findings.append(Finding("error", "no-ports", rel, line_of(text, "ports:") or svc_line,
                                    f"service '{name}' binds host ports; only Traefik exposes traffic"))
        nets = service_networks(svc)
        if "infra_network" in nets:
            uses_infra = True
        labels = labels_of(svc)
        if labels.get("traefik.enable", "").lower() != "true":
            continue
        routers = routers_of(labels)
        public = {r: v for r, v in routers.items() if v.get("service") != "api@internal"}
        if not routers:
            findings.append(Finding("error", "labels-rule", rel, svc_line,
                                    f"service '{name}' sets traefik.enable=true but defines no router rule"))
            continue
        for router, spec in public.items():
            rule = spec.get("rule", "")
            if not rule:
                findings.append(Finding("error", "labels-rule", rel, svc_line,
                                        f"router '{router}' has no rule"))
            else:
                if "${DOMAIN}" not in rule:
                    findings.append(Finding("error", "labels-rule", rel, line_of(text, rule[:30]) or svc_line,
                                            f"router '{router}' rule must include Host(`<name>.${{DOMAIN}}`)"))
                if "${TAIL_ID}.ts.net" not in rule:
                    findings.append(Finding("error", "labels-rule", rel, line_of(text, rule[:30]) or svc_line,
                                            f"router '{router}' rule must include Host(`<name>.${{TAIL_ID}}.ts.net`)"))
            if spec.get("entrypoints") != "web":
                findings.append(Finding("error", "labels-entrypoint", rel, svc_line,
                                        f"router '{router}' must set traefik.http.routers.{router}.entrypoints=web"))
        if public:
            if not any(re.match(r"traefik\.http\.services\.[^.]+\.loadbalancer\.server\.port$", k) for k in labels):
                findings.append(Finding("error", "labels-port", rel, svc_line,
                                        f"service '{name}' needs traefik.http.services.<name>.loadbalancer.server.port"))
            missing = []
            if labels.get("tsdproxy.enable", "").lower() != "true":
                missing.append("tsdproxy.enable=true")
            if not labels.get("tsdproxy.name"):
                missing.append("tsdproxy.name")
            if labels.get("tsdproxy.target") != "traefik":
                missing.append("tsdproxy.target=traefik")
            if labels.get("tsdproxy.container_port") != "80":
                missing.append("tsdproxy.container_port=80")
            if missing:
                findings.append(Finding("error", "labels-tsdproxy", rel, svc_line,
                                        f"service '{name}' is missing TSDProxy labels: {', '.join(missing)}"))
            if "infra_network" not in nets and not str(svc.get("network_mode", "")).startswith("service:"):
                findings.append(Finding("error", "network", rel, svc_line,
                                        f"service '{name}' is routed by Traefik but not attached to infra_network"))
    if uses_infra:
        infra = top_networks.get("infra_network") if isinstance(top_networks, dict) else None
        if not (isinstance(infra, dict) and infra.get("external") is True):
            findings.append(Finding("error", "network-external", rel, line_of(text, "networks:"),
                                    "infra_network must be declared with 'external: true'"))
    return findings


def compose_cli() -> list[str] | None:
    docker = shutil.which("docker")
    if docker and run([docker, "compose", "version"]).returncode == 0:
        return [docker, "compose"]
    legacy = shutil.which("docker-compose")
    if legacy:
        return [legacy]
    return None


PATH_VAR_RE = re.compile(r"""^\s*-\s*["']?\$\{([A-Za-z_][A-Za-z0-9_]*)[^}]*\}[^:\s"']*:""", re.M)


DEFAULTED_VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(:?-)?")


def placeholder_env(text: str) -> dict[str, str]:
    """Dummy values for ${VAR}s so `compose config` can run without the real .env.

    Variables used as the source of a volume entry get an absolute path; a bare word
    there would be read as an (undefined) named volume.
    """
    path_vars = set(PATH_VAR_RE.findall(text))
    required = {var for var, default in DEFAULTED_VAR_RE.findall(text) if not default}
    return {var: ("/tmp/placeholder" if var in path_vars else "placeholder") for var in required}


def check_compose_config(root: Path, rel: str, ci: bool) -> list[Finding]:
    cli = compose_cli()
    if not cli:
        return []
    path = root / rel
    text = path.read_text(encoding="utf-8", errors="replace")
    env = dict(os.environ)
    for var, value in placeholder_env(text).items():
        env.setdefault(var, value)
    created: list[Path] = []
    try:
        doc = load_yaml(text) or {}
        for svc in (doc.get("services") or {}).values():
            entries = svc.get("env_file") if isinstance(svc, dict) else None
            if isinstance(entries, (str, dict)):
                entries = [entries]
            for entry in entries or []:
                env_path = entry.get("path") if isinstance(entry, dict) else entry
                if not env_path:
                    continue
                target = (path.parent / env_path).resolve()
                if not target.exists():
                    if not ci:
                        return [Finding("warning", "compose-config", rel, 0,
                                        f"skipped 'compose config': env_file {env_path} is missing locally")]
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text("", encoding="utf-8")
                    created.append(target)
        res = run([*cli, "-f", str(path), "config", "-q"], cwd=path.parent, env=env)
        if res.returncode != 0:
            msg = res.stderr.strip().splitlines()[-1] if res.stderr.strip() else "compose config failed"
            return [Finding("error", "compose-config", rel, 0, msg)]
        return []
    finally:
        for target in created:
            target.unlink(missing_ok=True)


def check_json(root: Path, rel: str) -> list[Finding]:
    text = (root / rel).read_text(encoding="utf-8", errors="replace")
    rendered = TEMPLATE_RE.sub("TEMPLATE", text)
    try:
        json.loads(rendered)
    except json.JSONDecodeError as exc:
        return [Finding("error", "json", rel, exc.lineno, f"invalid JSON: {exc.msg}")]
    return []


def check_shellcheck(root: Path, files: list[str]) -> list[Finding]:
    """Run shellcheck on LF-normalized content (Windows working copies may hold CRLF)."""
    exe = shutil.which("shellcheck")
    if not exe or not files:
        return []
    findings = []
    for rel in files:
        raw = (root / rel).read_bytes()
        if b"\r\n" in raw:
            findings.append(Finding("warning", "line-endings", rel, 0,
                                    "CRLF line endings in the working copy (the repo stores LF via "
                                    ".gitattributes; re-checkout the file)"))
        res = subprocess.run([exe, "-S", "warning", "-f", "gcc", "-"], cwd=root, capture_output=True,
                             input=raw.replace(b"\r\n", b"\n"))
        for line in res.stdout.decode("utf-8", "replace").splitlines():
            m = SHELLCHECK_RE.match(line)
            if not m:
                continue
            sev = "error" if m["sev"] == "error" else "warning"
            findings.append(Finding(sev, "shellcheck", rel, int(m["line"]), m["msg"]))
    return findings


def check_actionlint(root: Path, files: list[str]) -> list[Finding]:
    exe = shutil.which("actionlint")
    if not exe or not files:
        return []
    res = run([exe, "-oneline", *files], cwd=root)
    findings = []
    for line in res.stdout.splitlines():
        m = re.match(r"^(?P<file>.+?):(?P<line>\d+):(?P<col>\d+): (?P<msg>.*)$", line)
        if m:
            findings.append(Finding("error", "actionlint", m["file"], int(m["line"]), m["msg"]))
    return findings


def is_shell_script(root: Path, rel: str) -> bool:
    if rel.endswith(".sh"):
        return True
    try:
        head = (root / rel).open("rb").read(64)
    except OSError:
        return False
    return head.startswith(b"#!") and (b"sh" in head.split(b"\n", 1)[0])


def changed_files(root: Path, base: str | None) -> list[str]:
    files: set[str] = set()
    ref = base or "origin/main"
    if run(["git", "-C", str(root), "rev-parse", "--verify", "--quiet", ref]).returncode == 0:
        merge_base = git(root, "merge-base", ref, "HEAD").strip()
        files.update(git(root, "diff", "--name-only", "--diff-filter=ACMR", merge_base).splitlines())
    files.update(git(root, "diff", "--name-only", "--diff-filter=ACMR", "HEAD").splitlines())
    files.update(git(root, "ls-files", "--others", "--exclude-standard").splitlines())
    return sorted(f for f in files if f and (root / f).exists())


def validate(root: Path, cfg: dict, files: list[str] | None, ci: bool) -> list[Finding]:
    tracked = tracked_files(root)
    scope = files if files is not None else tracked
    scope = [f.replace("\\", "/") for f in scope]
    findings: list[Finding] = []

    # Repository-wide checks (cheap, always on).
    for rel in tracked:
        if ENV_FILE_RE.search(rel):
            findings.append(Finding("error", "tracked-env", rel, 0, "secret env files must never be committed"))
    exec_patterns = cfg["validate"].get("executables", [])
    if exec_patterns:
        for line in git(root, "ls-files", "-s").splitlines():
            meta, _, rel = line.partition("\t")
            mode = meta.split()[0]
            if matches_any(rel, exec_patterns) and mode != "100755":
                findings.append(Finding("error", "file-mode", rel, 0,
                                        "must be executable in git (git update-index --chmod=+x)"))

    compose = [f for f in scope if COMPOSE_RE.search(f) and (root / f).exists()]
    for rel in compose:
        findings += check_compose(root, rel, cfg)
        findings += check_compose_config(root, rel, ci)

    for rel in scope:
        if rel.endswith(".json") and (root / rel).exists():
            findings += check_json(root, rel)

    shells = [f for f in scope if (root / f).is_file() and is_shell_script(root, f)]
    findings += check_shellcheck(root, shells)

    workflows = [f for f in scope if re.match(r"^\.github/workflows/.+\.ya?ml$", f)]
    findings += check_actionlint(root, workflows)

    waivers = set(cfg["validate"].get("waivers", []))
    for f in findings:
        if f"{f.path}::{f.rule}" in waivers and f.severity == "error":
            f.severity = "waived"
    return findings


# --------------------------------------------------------------------------- map

def resolve_host(rule: str, cfg: dict, app: str) -> list[str]:
    hosts = re.findall(r"Host\(`([^`]+)`\)", rule)
    out = []
    for host in hosts:
        host = (host.replace("${DOMAIN}", cfg["domain"])
                    .replace("${TAIL_ID}.ts.net", cfg["tailnet"])
                    .replace("${APP_NAME}", app))
        out.append(host)
    return out


def map_compose(root: Path, rel: str, cfg: dict, app: str, repo_label: str) -> list[dict]:
    text = (root / rel).read_text(encoding="utf-8", errors="replace")
    try:
        doc = load_yaml(text) or {}
    except yaml.YAMLError:
        return []
    rows = []
    for name, svc in (doc.get("services") or {}).items():
        if not isinstance(svc, dict):
            continue
        labels = labels_of(svc)
        hosts: list[str] = []
        for spec in routers_of(labels).values():
            hosts += resolve_host(spec.get("rule", ""), cfg, app)
        port = next((v for k, v in labels.items()
                     if re.match(r"traefik\.http\.services\.[^.]+\.loadbalancer\.server\.port$", k)), "")
        rows.append({
            "repo": repo_label,
            "file": rel,
            "service": name,
            "container": str(svc.get("container_name", "")).replace("${APP_NAME}", app),
            "image": svc.get("image") or ("build:" + str(svc.get("build"))) if svc.get("build") else svc.get("image", ""),
            "networks": service_networks(svc) or ([svc["network_mode"]] if svc.get("network_mode") else []),
            "hosts": hosts,
            "port": port,
            "volumes": [v.replace("${APP_NAME}", app) for v in bind_sources(svc)],
            "env": sorted(set(VAR_RE.findall(json.dumps(svc)))),
        })
    return rows


def build_map(root: Path, cfg: dict) -> list[dict]:
    rows = []
    label = "stacks" if cfg["kind"] == "stacks" else cfg["app"]
    for rel in tracked_files(root):
        if COMPOSE_RE.search(rel):
            rows += map_compose(root, rel, cfg, cfg["app"], label)
    if cfg["kind"] == "stacks" and (root / "projects").is_dir():
        for proj in sorted((root / "projects").iterdir()):
            if (proj / ".git").exists():
                pcfg = load_config(proj)
                pcfg.setdefault("domain", cfg["domain"])
                for rel in tracked_files(proj):
                    if COMPOSE_RE.search(rel):
                        rows += map_compose(proj, rel, pcfg, pcfg["app"], f"projects/{proj.name}")
    return rows


def render_map_md(rows: list[dict]) -> str:
    out = ["| repo | service | hosts | port | networks | volumes (host) |",
           "|---|---|---|---|---|---|"]
    for r in rows:
        out.append("| {repo} | {service} | {hosts} | {port} | {nets} | {vols} |".format(
            repo=r["repo"], service=r["service"], hosts="<br>".join(r["hosts"]) or "-",
            port=r["port"] or "-", nets=", ".join(r["networks"]) or "-",
            vols="<br>".join(r["volumes"]) or "-"))
    return "\n".join(out)


# --------------------------------------------------------------------------- risk

def compose_at(root: Path, ref: str, rel: str) -> dict:
    res = run(["git", "-C", str(root), "show", f"{ref}:{rel}"])
    if res.returncode != 0:
        return {}
    try:
        doc = load_yaml(res.stdout) or {}
    except yaml.YAMLError:
        return {}
    return doc.get("services") or {} if isinstance(doc, dict) else {}


def privileged_traits(svc: dict) -> set[str]:
    traits = set()
    if svc.get("privileged"):
        traits.add("privileged")
    if svc.get("cap_add"):
        traits.add("cap_add")
    if str(svc.get("network_mode", "")) == "host":
        traits.add("network_mode=host")
    if str(svc.get("pid", "")) == "host":
        traits.add("pid=host")
    if any("docker.sock" in str(v) for v in svc.get("volumes") or []):
        traits.add("docker.sock")
    return traits


def risk(root: Path, cfg: dict, base: str, head: str) -> dict:
    reasons: list[str] = []
    numstat = git(root, "diff", "--numstat", f"{base}...{head}").splitlines()
    files, lines = [], 0
    for row in numstat:
        parts = row.split("\t")
        if len(parts) == 3:
            added, deleted, rel = parts
            files.append(rel)
            lines += (int(added) if added.isdigit() else 0) + (int(deleted) if deleted.isdigit() else 0)
    for rel in files:
        hits = matches_any(rel, cfg.get("protected", []))
        if hits:
            reasons.append(f"protected: {rel} (matches {hits[0]})")
    max_lines = int(cfg.get("risk", {}).get("max_lines", 400))
    if lines > max_lines:
        reasons.append(f"large-diff: {lines} changed lines > {max_lines}")
    hosts_changed: list[str] = []
    for rel in files:
        if not COMPOSE_RE.search(rel):
            continue
        before, after = compose_at(root, base, rel), compose_at(root, head, rel)
        for name in sorted(set(before) | set(after)):
            b, a = before.get(name), after.get(name)
            if b and not a:
                reasons.append(f"service-removed: {name} ({rel})")
                continue
            if not isinstance(a, dict):
                continue
            b = b if isinstance(b, dict) else {}
            rules_b = {s.get("rule") for s in routers_of(labels_of(b)).values()}
            rules_a = {s.get("rule") for s in routers_of(labels_of(a)).values()}
            if rules_a - rules_b:
                reasons.append(f"route-change: {name} ({rel})")
                for rule in rules_a - rules_b:
                    hosts_changed += resolve_host(rule or "", cfg, cfg["app"])
            if b and set(bind_sources(a)) != set(bind_sources(b)):
                reasons.append(f"volume-change: {name} ({rel})")
            new_traits = privileged_traits(a) - privileged_traits(b)
            if new_traits:
                reasons.append(f"privilege: {name} gains {', '.join(sorted(new_traits))} ({rel})")
            if a.get("ports") and a.get("ports") != b.get("ports"):
                reasons.append(f"ports: {name} ({rel})")
    level = "high" if any(r.split(":", 1)[0] in HIGH_RISK_REASONS for r in reasons) else "low"
    return {"level": level, "reasons": reasons, "files": files, "changed_lines": lines,
            "hosts_changed": sorted(set(hosts_changed))}


def changed_service_hosts(root: Path, cfg: dict, base: str, head: str) -> list[str]:
    """Public hosts of services whose compose definition changed between base and head."""
    hosts: set[str] = set()
    files = git(root, "diff", "--name-only", f"{base}...{head}").splitlines()
    for rel in files:
        if not COMPOSE_RE.search(rel):
            continue
        before, after = compose_at(root, base, rel), compose_at(root, head, rel)
        for name, svc in after.items():
            if isinstance(svc, dict) and svc != before.get(name):
                for spec in routers_of(labels_of(svc)).values():
                    hosts.update(h for h in resolve_host(spec.get("rule", ""), cfg, cfg["app"])
                                 if not h.endswith(cfg["tailnet"]))
    return sorted(hosts)


# --------------------------------------------------------------------------- cli

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="labcheck", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repo", default=".", help="path inside the repository (default: cwd)")
    parser.add_argument("--version", action="version", version=LABCHECK_VERSION)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_val = sub.add_parser("validate", help="run static checks")
    group = p_val.add_mutually_exclusive_group()
    group.add_argument("--all", action="store_true", help="check every tracked file (default)")
    group.add_argument("--changed", nargs="?", const="origin/main", metavar="BASE",
                       help="check files changed since BASE (default origin/main) plus local changes")
    group.add_argument("--files", nargs="+", metavar="FILE", help="check only these files")
    p_val.add_argument("--ci", action="store_true", help="CI mode: create missing env_files temporarily")
    p_val.add_argument("--json", action="store_true")

    p_map = sub.add_parser("map", help="print the service map")
    p_map.add_argument("--format", choices=["md", "json"], default="md")

    p_risk = sub.add_parser("risk", help="classify the risk of a change")
    p_risk.add_argument("--base", default="origin/main")
    p_risk.add_argument("--head", default="HEAD")
    p_risk.add_argument("--json", action="store_true")

    args = parser.parse_args(argv)
    root = repo_root(Path(args.repo).resolve())
    cfg = load_config(root)

    if args.cmd == "validate":
        files = None
        if args.changed:
            files = changed_files(root, args.changed)
        elif args.files:
            files = []
            for f in args.files:
                p = Path(f)
                p = p if p.is_absolute() else Path.cwd() / p
                try:
                    files.append(p.resolve().relative_to(root.resolve()).as_posix())
                except ValueError:
                    continue
        findings = validate(root, cfg, files, args.ci)
        errors = [f for f in findings if f.severity == "error"]
        if args.json:
            print(json.dumps({"ok": not errors, "findings": [asdict(f) for f in findings]}, indent=2))
        else:
            for f in findings:
                print(f.render())
            checked = "all tracked files" if files is None else f"{len(files)} file(s)"
            tools = [t for t in ("shellcheck", "actionlint") if shutil.which(t)]
            if compose_cli():
                tools.append("compose")
            print(f"labcheck {LABCHECK_VERSION}: {len(errors)} error(s), "
                  f"{sum(f.severity == 'warning' for f in findings)} warning(s) in {checked}"
                  f" [tools: {', '.join(tools) or 'none'}]")
        return 1 if errors else 0

    if args.cmd == "map":
        rows = build_map(root, cfg)
        print(json.dumps(rows, indent=2) if args.format == "json" else render_map_md(rows))
        return 0

    if args.cmd == "risk":
        result = risk(root, cfg, args.base, args.head)
        if args.json:
            print(json.dumps(result, indent=2))
        else:
            print(f"risk: {result['level']} ({result['changed_lines']} lines, {len(result['files'])} files)")
            for reason in result["reasons"]:
                print(f"  - {reason}")
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
