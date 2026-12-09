#!/usr/bin/env python3
"""smeshnye-anekdoty.com, «Бородатые анекдоты» -> out/jokes.sql (запас для бота, если Cloudflare не пускают на сайт).

Каждый запуск берёт 2 случайные страницы категории (из ~30). Строки кладутся в таблицу jokes с day = 'p:<дата>:<номер>'.
Бот берёт оттуда случайный анекдот, только если прямой запрос к сайту не удался; мат бот закрывает звёздочками сам.
"""
from __future__ import annotations

import datetime as dt
import html as htmllib
import random
import re
import sys
import time
from pathlib import Path

import httpx

URL = "https://smeshnye-anekdoty.com/cat/4"
PAGES = 30
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      "Accept-Language": "ru-RU,ru;q=0.9"}
# темы, которые не присылаем (тот же список, что JOKE_BAD в worker/src/index.js)
BAD = re.compile(r"проститутк|шлюх|сиськ|трахат|трахн|секс|путин|путл", re.I)
ITEM = re.compile(r'<div class="item joke-\d+">([\s\S]*?)<div class="footer">', re.I)


def clean(x: str) -> str:
    x = re.sub(r"</p>\s*<p[^>]*>", "\n", x, flags=re.I)
    x = re.sub(r"<br\s*/?>", "\n", x, flags=re.I)
    x = re.sub(r"<[^>]+>", "", x)
    x = htmllib.unescape(x).replace("\xa0", " ")
    x = re.sub(r"[ \t\r\f\v]+", " ", x)
    return re.sub(r" *\n *", "\n", x).strip()


def parse(page: str) -> list[str]:
    out = []
    for m in ITEM.finditer(page):
        t = clean(m.group(1))
        if 30 <= len(t) <= 900 and not BAD.search(t) and t not in out:
            out.append(t)
    return out


def q(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def main() -> int:
    items: list[str] = []
    for p in random.sample(range(1, PAGES + 1), 2):
        url = URL if p == 1 else f"{URL}?p_={p}"
        r = httpx.get(url, headers=UA, timeout=30, follow_redirects=True)
        print("стр.", p, "HTTP", r.status_code, len(r.content))
        if r.status_code == 200:
            items += [t for t in parse(r.text) if t not in items]
        time.sleep(1)
    print("анекдотов:", len(items))
    Path("out").mkdir(exist_ok=True)
    today = dt.datetime.now(dt.timezone(dt.timedelta(hours=5))).date()
    old = (today - dt.timedelta(days=14)).isoformat()
    sql = "".join(f"INSERT OR IGNORE INTO jokes (day, text) SELECT {q(f'p:{today.isoformat()}:{i:03d}')}, {q(t)} "
                  f"WHERE NOT EXISTS (SELECT 1 FROM jokes WHERE text = {q(t)});\n" for i, t in enumerate(items[:200]))
    sql += f"DELETE FROM jokes WHERE day LIKE 'p:%' AND day < {q('p:' + old)};\n"
    sql += "DELETE FROM jokes WHERE day LIKE 'p:%' AND day NOT GLOB 'p:[0-9][0-9][0-9][0-9]-*';\n"
    Path("out/jokes.sql").write_text(sql, encoding="utf-8")
    return 0 if items else 1


if __name__ == "__main__":
    sys.exit(main())
