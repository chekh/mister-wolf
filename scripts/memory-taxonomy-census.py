#!/usr/bin/env python3
"""Count memory objects by type and note facet across local .wolf memory stores.

Scans each <root>/.wolf/memory directory recursively for Markdown memory objects
and reads the YAML frontmatter (type, facet, status). The result is printed as JSON.

Usage:
  python3 scripts/memory-taxonomy-census.py [roots ...] [--exclude SUBSTRING ...]

Input: one or more directories to search (default: ~/Development).
Output: JSON with counts by type, by note facet, and by store.
Requires: python3 and PyYAML.
"""
import argparse
import collections
import json
import os
import sys

import yaml


def find_stores(root):
    stores = []
    for dirpath, dirnames, _ in os.walk(os.path.expanduser(root)):
        dirnames[:] = [d for d in dirnames if d not in ("node_modules", ".git", "Library")]
        if os.path.basename(dirpath) == ".wolf":
            stores.append(dirpath)
            dirnames[:] = []
    return stores


def frontmatter(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            lines = []
            opened = False
            for line in fh:
                if line.strip() == "---":
                    if opened:
                        break
                    opened = True
                    continue
                if opened:
                    lines.append(line)
    except OSError:
        return {}
    if not lines:
        return {}
    try:
        data = yaml.safe_load("".join(lines))
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def main():
    parser = argparse.ArgumentParser(description="Memory taxonomy census over local .wolf stores")
    parser.add_argument("roots", nargs="*", default=["~/Development"])
    parser.add_argument("--exclude", action="append", default=[])
    args = parser.parse_args()

    stores = []
    seen = set()
    for root in args.roots:
        for store in find_stores(root):
            if store not in seen:
                seen.add(store)
                stores.append(store)

    stores = [s for s in sorted(stores) if not any(x in s for x in args.exclude)]
    types = collections.Counter()
    facets = collections.Counter()
    statuses = collections.Counter()
    by_store = collections.Counter()
    total = 0
    scanned = 0

    for store in stores:
        memory = os.path.join(store, "memory")
        if not os.path.isdir(memory):
            continue
        scanned += 1
        for dirpath, dirnames, filenames in os.walk(memory):
            dirnames[:] = [d for d in dirnames if d not in ("briefs", "cache")]
            for name in filenames:
                if not name.endswith(".md"):
                    continue
                data = frontmatter(os.path.join(dirpath, name))
                mtype = data.get("type") or "<missing>"
                types[mtype] += 1
                if mtype == "note":
                    facets[data.get("facet") or "<missing>"] += 1
                if data.get("status") is not None:
                    statuses[str(data.get("status"))] += 1
                by_store[os.path.relpath(store, os.path.dirname(os.path.expanduser(args.roots[0])) if len(args.roots) > 0 else ".")] += 1
                total += 1

    result = {
        "stores_found": len(stores),
        "stores_with_memory": scanned,
        "objects": total,
        "types": dict(types.most_common()),
        "note_facets": dict(facets.most_common()),
        "statuses": dict(statuses.most_common()),
        "by_store": dict(by_store.most_common()),
    }
    json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
    print()


if __name__ == "__main__":
    main()
