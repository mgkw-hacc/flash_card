#!/usr/bin/env python3
"""data/cards.json の全カードの読み上げ音声を VOICEVOX で生成し、audio/ に保存する。

使い方（VOICEVOX を起動した状態で）:
    python3 tools/generate_audio.py            # 未生成のものだけ作る
    python3 tools/generate_audio.py --force    # すべて作り直す
    python3 tools/generate_audio.py --speaker 3 --speed 1.2

出力: audio/<setId>/<cardId>.m4a      カードの読み上げ
      audio/<setId>/q_<cardId>.m4a    クイズの問題文（「〇〇はどっちかな？」）
      audio/phrases/<key>.m4a         決まり文句
（AAC, macOS 標準の afconvert で変換）
"""
import argparse
import json
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENGINE = "http://127.0.0.1:50021"
DIGITS = ["", "いち", "に", "さん", "よん", "ご", "ろく", "なな", "はち", "きゅう"]


def number_reading(n: int) -> str:
    if n == 100:
        return "ひゃく"
    tens, ones = divmod(n, 10)
    head = "" if tens == 0 else ("" if tens == 1 else DIGITS[tens]) + "じゅう"
    return head + DIGITS[ones]


def expand_cards(card_set):
    """アプリ側 (app.js の expandSet) と同じ規則でカードを展開する。"""
    gen = card_set.get("generator")
    if gen == "kana":
        return [{"id": format(ord(c), "x"), "reading": c} for c in card_set["chars"]]
    if gen == "dots":
        return [{"id": str(n), "reading": number_reading(n)}
                for n in range(card_set["min"], card_set["max"] + 1)]
    return [{"id": c["id"], "reading": c.get("reading", c["label"])} for c in card_set["cards"]]


def post(path, params, body=None):
    url = f"{ENGINE}{path}?{urllib.parse.urlencode(params)}"
    data = json.dumps(body).encode() if body is not None else b""
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as res:
        return res.read()


def synthesize(text, out_path, speaker, speed, pitch):
    query = json.loads(post("/audio_query", {"text": text, "speaker": speaker}))
    query["speedScale"] = speed
    query["pitchScale"] = pitch
    query["prePhonemeLength"] = 0.02   # 高速フラッシュ用に前後の無音を詰める
    query["postPhonemeLength"] = 0.05
    wav = post("/synthesis", {"speaker": speaker}, query)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(suffix=".wav") as tmp:
        tmp.write(wav)
        tmp.flush()
        subprocess.run(["afconvert", tmp.name, str(out_path), "-f", "m4af", "-d", "aac", "-b", "64000"],
                       check=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--speaker", type=int, default=1, help="1 = ずんだもん（あまあま）")
    ap.add_argument("--speed", type=float, default=1.2)
    ap.add_argument("--pitch", type=float, default=0.03)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    try:
        urllib.request.urlopen(f"{ENGINE}/version", timeout=3)
    except Exception:
        sys.exit("VOICEVOX エンジンに接続できません。VOICEVOX を起動してください。")

    data = json.loads((ROOT / "data/cards.json").read_text(encoding="utf-8"))
    jobs = [(text, ROOT / "audio/phrases" / f"{key}.m4a") for key, text in data["phrases"].items()]
    for card_set in data["sets"]:
        for card in expand_cards(card_set):
            folder = ROOT / "audio" / card_set["id"]
            jobs.append((card["reading"], folder / f"{card['id']}.m4a"))
            # クイズの問題文（「いぬはどっちかな？」）
            jobs.append((f"{card['reading']}はどっちかな？", folder / f"q_{card['id']}.m4a"))

    made = 0
    for i, (text, path) in enumerate(jobs, 1):
        if path.exists() and not args.force:
            continue
        synthesize(text, path, args.speaker, args.speed, args.pitch)
        made += 1
        print(f"[{i}/{len(jobs)}] {path.relative_to(ROOT)}  {text}")
    print(f"完了: {made} 件生成（全 {len(jobs)} 件）")


if __name__ == "__main__":
    main()
