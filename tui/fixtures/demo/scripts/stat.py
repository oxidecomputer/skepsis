"""Count added and removed lines per file in a patch on stdin.

Prints one line per file, then a total, like `git diff --stat` without the bars.
"""
import sys
from collections import defaultdict


def count(lines):
    counts = defaultdict(lambda: [0, 0])
    path = None
    for line in lines:
        if line.startswith("diff --git "):
            path = line.split(" b/")[-1].strip()
        elif line.startswith("+") and not line.startswith("+++"):
            counts[path][0] += 1
        elif line.startswith("-") and not line.startswith("---"):
            counts[path][1] += 1
    return counts


def main():
    counts = count(sys.stdin)
    for path, (add, rem) in sorted(counts.items()):
        print(f"{add:5} {rem:5}  {path}")
    total = [sum(c[i] for c in counts.values()) for i in (0, 1)]
    print(f"{total[0]:5} {total[1]:5}  {len(counts)} files")


if __name__ == "__main__":
    main()
