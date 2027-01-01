"""Add Mac-only notices to the staged copy and independently check the installed copy."""
import hashlib
from html import escape
import json
from pathlib import Path
import re
import sys
from urllib.parse import quote

SOURCES = Path(__file__).with_name("Notices")
UPSTREAM = {
    "dtc": "https://github.com/dgibson/dtc/tree/v1.8.1",
    "glib": "https://github.com/GNOME/glib/tree/2.90.2/LICENSES",
}
# The first four texts are byte-for-byte upstream files. The last collects
# the copyright lines from libfdt source headers, including the named authors.
FILES = {
    "README.dtc-license.txt": ("dtc", "8a516adc332c25503be9de4a511f9fce45370761a67046811b1c5a5268f2327a"),
    "COPYING-dtc-GPL.txt": ("dtc", "8177f97513213526df2cf6184d8ff986c675afb514d4e68a404010521b880643"),
    "LICENSE-libfdt-BSD-2-Clause.txt": ("dtc", "6313108c23efffa36948f8b2cff1560a5935373b527b0e1a837cc77e6ed1bacd"),
    "COPYING-glib-LGPL-2.1.txt": ("glib", "fa6f36630bb1e0c571d34b2bbdf188d08495c9dbf58f28cac112f303fc1f58fb"),
    "COPYRIGHT-libfdt.txt": ("dtc", "71df360455c0d23ae3a259b87ebdfe13499bd106443641cd4fd41a9d13e13ea3"),
}
VERSIONS = {"dtc": {"1.8.1"}, "glib": {"2.90.2", "2.90.3"}}


def verified(path, expected):
    if path.is_symlink() or not path.is_file():
        raise ValueError("expected regular notice: " + path.name)
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("notice digest mismatch: " + path.name)
    return data


def supplement(base, packages, stage=False):
    result = {}
    for package, item in packages.items():
        if not re.fullmatch(r"[a-z0-9@+_.-]+/[a-zA-Z0-9_+.~-]+", package) or ".." in package:
            raise ValueError("unexpected Homebrew path")
        formula, version = package.split("/")
        if formula not in UPSTREAM:
            continue
        if version.split("_")[0] not in VERSIONS[formula]:
            raise ValueError("check upstream texts for new Homebrew version: " + package)
        folder = base / package / "licenses"
        if folder.resolve() != base.resolve() / package / "licenses":
            raise ValueError("unexpected notice directory")
        if stage:
            folder.mkdir(parents=True, exist_ok=True)
        records = {}
        for name, (owner, sha) in FILES.items():
            if owner != formula:
                continue
            entry = "licenses/" + name
            target = folder / name
            if stage:
                data = verified(SOURCES / name, sha)
                if not target.exists():
                    with target.open("xb") as out:
                        out.write(data)
                item["files"][entry] = sha
            if item["files"].get(entry) != sha:
                raise ValueError("missing notice inventory: " + entry)
            verified(target, sha)
            records[name] = sha
        result[package] = dict(source=UPSTREAM[formula], documents=records)
    return result


def index(resources, tools, go):
    def link(path):
        relative = path.relative_to(resources).as_posix()
        path.resolve(strict=True).relative_to(resources.resolve())
        if not path.is_file() or not path.stat().st_size:
            raise ValueError("empty document: " + relative)
        return f'<a href="{quote(relative)}">{escape(path.name)}</a>'

    def row(label, docs):
        return f'<li><b>{escape(label)}</b>{" ".join(link(doc) for doc in docs)}</li>'

    css = """body{max-width:880px;margin:3em auto;padding:0 20px;font:16px/1.7 system-ui;
    color:#242429;background:#fafafa}h2{margin-top:2em}ul{list-style:none;padding:0}
    li{padding:12px 0;border-bottom:1px solid #8884;overflow-wrap:anywhere}b{display:block}
    a{color:#b72148;margin-right:16px}@media(prefers-color-scheme:dark){
    body{background:#1d1d20;color:#eee}a{color:#ff809d}}"""
    page = ['<!doctype html><html lang="zh-CN"><meta charset="utf-8">',
            '<title>第三方许可 · Apple Music Downloader</title><style>' + css + '</style>',
            '<h1>第三方许可与声明</h1><p>macOS · Apple Silicon</p>',
            '<p>原始许可文件及构建记录随应用保存在本机。第三方材料的再分发授权仍在审核中。</p>',
            '<ul>', row("项目", [resources / n for n in ("LICENSE", "NOTICE", "MAC-NOTICE.txt")])]
    licenses = resources / "third-party-licenses"
    page.append(row("其他组件", sorted(p for p in licenses.glob("*-LICENSE") if p.is_file())))
    page.append('</ul><h2>运行环境</h2><ul>')
    for path in sorted((resources / "native-runtime/notices").glob("*")):
        if path.is_file():
            page.append(row(path.stem, [path]))
    page.append('</ul><h2>Homebrew</h2><ul>')
    for package, item in sorted(tools["homebrew"].items()):
        docs = [licenses / "mac-tools" / package / name for name in sorted(item["files"])
                if Path(name).name.upper().startswith(("COPYING", "LICENSE", "LICENCE", "NOTICE", "COPYRIGHT", "README.DTC"))]
        if not docs:
            raise ValueError("missing license for " + package)
        page.append(row(package, docs))
    page.append('</ul><h2>Go</h2><ul>')
    root = resources / "service-go"
    page.append(row("Go 标准库", [root / go["standardLibraryLicense"]["path"]]))
    for module in go["modules"]:
        page.append(row(module["module"] + " " + module["version"],
                        [root / doc["path"] for doc in module["licenseCandidates"]]))
    return ("\n".join(page) + "</ul></html>\n").encode()


def install(resources):
    manifest = resources / "native-runtime/evidence/runtime-tools.json"
    tools = json.loads(manifest.read_bytes())
    supplement(resources / "third-party-licenses/mac-tools", tools["homebrew"], stage=True)
    manifest.write_text(json.dumps(tools, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    go = json.loads((resources / "service-go/inventory.json").read_bytes())
    (resources / "THIRD-PARTY.html").write_bytes(index(resources, tools, go))


if __name__ == "__main__":
    install(Path(sys.argv[1]))
