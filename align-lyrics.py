import argparse
import hashlib
import json
import re
import subprocess
import sys
import unicodedata
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import numpy as np
import onnxruntime as ort
from bs4 import BeautifulSoup
from transformers import SeamlessM4TFeatureExtractor


SAMPLE_RATE = 16_000
STEP_SECONDS = 26
CONTEXT_SECONDS = 2
FRAMES_PER_SECOND = 50


def read_lyrics(params):
    params = urlencode(params)
    request = Request(f'http://127.0.0.1:48761/song?{params}', headers={'Origin': 'https://xpui.app.spotify.com'})
    with urlopen(request, timeout=12) as response:
        page = BeautifulSoup(response.read(2 * 1024 * 1024), 'html.parser')
    for tag in page.select('script, style, noscript, [data-exclude-from-selection="true"]'):
        tag.decompose()
    sections = page.select('[data-lyrics-container="true"]') or page.select('#lyrics')[:1]
    for tag in page.select('br'):
        tag.replace_with('\n')
    text = '\n\n'.join(filter(None, (section.get_text().strip() for section in sections)))
    if not text:
        raise ValueError('The Genius page does not contain lyrics.')
    return text.replace('\r\n', '\n').replace('\r', '\n')


def get_lyrics(genius_path):
    try:
        return read_lyrics({'path': genius_path, 'source': 'genius'})
    except (URLError, ValueError):
        text = read_lyrics({'path': genius_path})
        print('Mirror copy. Genius can have newer lyrics.', file=sys.stderr)
        return text


def lyric_line_hashes(text):
    hashes = []
    for index, line in enumerate(text.split('\n')):
        line = line.strip()
        if re.fullmatch(r'\[.*\]', line):
            continue
        decomposed = unicodedata.normalize('NFKD', line.replace("'", '').replace('\u2019', '')).lower()
        key = ' '.join(''.join(char if unicodedata.category(char)[0] in 'LN' else ' '
                               for char in decomposed if unicodedata.category(char)[0] != 'M').split())
        if key:
            hashes.append({'index': index, 'key': hashlib.sha256(key.encode('utf-8')).hexdigest()})
    return hashes


def read_audio(path):
    source = path.resolve(strict=True)
    if not source.is_file():
        raise ValueError('Select a local audio or video file.')
    args = ['ffmpeg', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', str(source), '-t', '601', '-vn',
            '-ar', str(SAMPLE_RATE), '-ac', '1', '-f', 'f32le', 'pipe:1']
    return np.frombuffer(subprocess.check_output(args, timeout=120), dtype='<f4')


def infer(audio, model_path):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 8
    session = ort.InferenceSession(str(model_path), sess_options=options, providers=['CPUExecutionProvider'])
    frontend = SeamlessM4TFeatureExtractor()
    step = STEP_SECONDS * SAMPLE_RATE
    context = CONTEXT_SECONDS * SAMPLE_RATE
    blocks = []
    for start in range(0, len(audio), step):
        left = max(0, start - context)
        right = min(len(audio), start + step + context)
        encoded = frontend(audio[left:right], sampling_rate=SAMPLE_RATE, return_tensors='np')
        features = encoded.input_features.astype(np.float32, copy=False)
        mask = encoded.attention_mask.astype(np.int64, copy=False)
        scores = session.run(['log_probs'], {'features': features, 'attention_mask': mask})[0][0]
        first = (start - left) * FRAMES_PER_SECOND // SAMPLE_RATE
        blocks.append(scores[first:first + STEP_SECONDS * FRAMES_PER_SECOND])
    return np.concatenate(blocks)


def targets(text, vocab):
    tokens = [vocab['|']]
    ranges = []
    for index, row in enumerate(text.split('\n')):
        row = row.strip()
        if not row or re.fullmatch(r'\[.*\]', row):
            continue
        row = unicodedata.normalize('NFKC', row).lower().replace('\u2019', "'")
        row = re.sub(r'\[[^\]]*\]', '', row)
        row = re.sub(r'\([^()]*\)', '', row).strip() or row
        words = re.findall(r"[^\W_]+(?:'[^\W_]+)*", row)
        if not words:
            continue
        begin = len(tokens)
        for word in words:
            for char in word:
                if char not in vocab:
                    raise ValueError('The model does not support a character in these lyrics.')
                tokens.append(vocab[char])
            tokens.append(vocab['|'])
        ranges.append((index, begin, len(tokens) - 1))
    if not ranges:
        raise ValueError('The lyrics do not contain lines to align.')
    return np.asarray(tokens, dtype=np.int32), ranges


def ctc_path(scores, tokens):
    states = np.zeros(2 * len(tokens) + 1, dtype=np.int32)
    states[1::2] = tokens
    frames = len(scores)
    if len(tokens) > frames or frames * len(states) > 160_000_000:
        raise ValueError('The audio and lyrics do not have a usable alignment size.')
    can_skip = np.zeros(len(states), dtype=bool)
    can_skip[3::2] = tokens[1:] != tokens[:-1]
    moves = np.empty((frames, len(states)), dtype=np.uint8)
    previous = np.full(len(states), -np.inf, dtype=np.float32)
    previous[0] = 0
    choices = np.full((3, len(states)), -np.inf, dtype=np.float32)
    for frame, log_probs in enumerate(scores):
        choices[0] = previous
        choices[1, 1:] = previous[:-1]
        choices[2, 2:] = np.where(can_skip[2:], previous[:-2], -np.inf)
        moves[frame] = np.argmax(choices, axis=0)
        previous = np.max(choices, axis=0) + log_probs[states]
    state = len(states) - (1 if previous[-1] > previous[-2] else 2)
    if not np.isfinite(previous[state]):
        raise ValueError('The model cannot align the lyrics to this recording.')

    first = np.full(len(tokens), frames, dtype=np.int32)
    last = np.zeros(len(tokens), dtype=np.int32)
    best = np.full(len(tokens), -np.inf, dtype=np.float32)
    for frame in range(frames - 1, -1, -1):
        if state % 2:
            token = state // 2
            first[token] = frame
            last[token] = max(last[token], frame)
            best[token] = max(best[token], scores[frame, tokens[token]])
        state -= int(moves[frame, state])
    return first, last, np.exp(best)


def line_cues(text, vocab, scores, report=False):
    tokens, ranges = targets(text, vocab)
    first, last, strength = ctc_path(scores, tokens)
    cues = []
    accepted = 0
    for index, begin, end in ranges:
        is_char = tokens[begin:end] != vocab['|']
        support = float(np.mean(strength[begin:end][is_char] >= 0.15))
        start = int(first[begin]) * 20
        stop = int(last[end - 1]) * 20
        if report:
            print(f'Line {index + 1:3}: {start / 1000:6.2f}s to {stop / 1000:6.2f}s, support {support:.0%}')
        supported = support >= 0.5
        accepted += supported
        if cues and start - previous_stop >= 2400 and cues[-1]['line'] >= 0:
            cues.append({'line': -1, 'start': previous_stop + 400})
        if supported or (cues and cues[-1]['line'] >= 0):
            cues.append({'line': index if supported else -1, 'start': start})
        previous_stop = stop
    if accepted < len(ranges) * 0.8:
        raise ValueError(f'The audio matched only {accepted} of {len(ranges)} lines. No timing was saved.')
    if cues[-1]['line'] >= 0:
        end = min(previous_stop + 400, len(scores) * 20 - 20)
        if end > cues[-1]['start']:
            cues.append({'line': -1, 'start': end})
    return cues, accepted, len(ranges)


def main():
    parser = argparse.ArgumentParser(description='Find Genius line timestamps in a local copy of a recording.')
    parser.add_argument('audio', type=Path, help='local file with the full recording')
    parser.add_argument('--genius-path', required=True, help='Genius song path, for example /Artist-song-lyrics')
    parser.add_argument('--track-id', required=True, help='Spotify ID for this exact recording')
    parser.add_argument('--duration-ms', required=True, type=int, help='Spotify duration in milliseconds')
    parser.add_argument('--model-dir', required=True, type=Path, help='folder with aligner-int8.onnx and vocab.json')
    parser.add_argument('--output-dir', required=True, type=Path, help='timing folder next to the Spotify relay')
    parser.add_argument('--report', action='store_true', help='print onset and model support for each line')
    args = parser.parse_args()
    if not re.fullmatch(r'[A-Za-z0-9]{22}', args.track_id) or not 1000 <= args.duration_ms <= 600_000:
        parser.error('Use a Spotify track ID and a duration between 1 and 600 seconds.')
    try:
        text = get_lyrics(args.genius_path)
        audio = read_audio(args.audio)
        length = round(len(audio) * 1000 / SAMPLE_RATE)
        if abs(length - args.duration_ms) > 750:
            raise ValueError(f'Audio duration {length} ms does not match Spotify duration {args.duration_ms} ms.')
        vocab = json.loads((args.model_dir / 'vocab.json').read_text(encoding='utf-8'))
        scores = infer(audio, args.model_dir / 'aligner-int8.onnx')
        cues, accepted, total = line_cues(text, vocab, scores, args.report)
        entry = {'duration': args.duration_ms, 'lyricsSha256': hashlib.sha256(text.encode('utf-8')).hexdigest(),
                 'lineHashes': lyric_line_hashes(text), 'positions': cues}
        args.output_dir.mkdir(parents=True, exist_ok=True)
        target = args.output_dir / f'{args.track_id}.json'
        temporary = target.with_suffix('.tmp')
        temporary.write_text(json.dumps(entry, separators=(',', ':')) + '\n', encoding='utf-8')
        temporary.replace(target)
        print(f'Saved audio timing for {accepted} of {total} lines to {target}.')
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
