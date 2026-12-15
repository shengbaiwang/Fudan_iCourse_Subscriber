"""Maintain the vault's editorial question index using stable note identities."""
import hashlib
from collections import defaultdict
from pathlib import Path
import re

from . import vault_catalog

WIKI = re.compile(r'\[\[((?:[^\[\]\n]|\[[^\[\]\n]*\])+)\]\]')
START = '<!-- sea:source-list -->'
END = '<!-- /sea:source-list -->'


def classify(schema, row):
    title = row['title']
    headings = ' '.join(re.findall(r'^#{1,6}\s+(.+)', row['body'], re.M))
    status = vault_catalog.status(row)
    if status == 'missing_audio':
        return [schema['review']['missing']], status
    if re.fullmatch(r'(?:课程|课堂)?(?:事务|考试|作业|调课|停课)(?:安排|通知|提醒|说明)', title):
        return [schema['review']['admin']], 'admin'
    scores = {key: sum(3 * (word in title) + (word in headings) for word in words)
              for key, words in schema['keywords'].items()}
    best = max(scores, key=scores.get)
    return [best if scores[best] else schema['review']['check']], 'ready'


def register(state, row):
    schema = state.get('problem_index')
    if not schema or row['kind'] == 'personal':
        return
    catalog = state.setdefault('catalog', {})
    if row['id'] not in catalog:
        topics, status = classify(schema, row)
        category = vault_catalog.subject(row['source_label'] if row['kind'] == 'course' else row['title'], row['kind'])
        fid = state.get('course_folders', {}).get(row.get('course_id'))
        parts = state['folders'].get(fid, '').split('/')
        if len(parts) >= 3 and parts[0] == vault_catalog.COURSES:
            category = parts[1]
        catalog[row['id']] = {'questions': topics, 'status': status, 'category': category,
                              'topics': [state['notes'][key]['title'] for key in topics]}


def update(shared, rows):
    state = shared.state
    schema = state.get('problem_index')
    if not schema or shared.conflicts:
        return
    entries = {k: e for k, e in state['notes'].items() if not e.get('deleted')}
    groups = defaultdict(set)
    for key, item in state['catalog'].items():
        if key in entries and key in rows and not key.startswith('personal:'):
            for page in item['questions']:
                groups[page].add(key)
    for page, children in schema['themes'].items():
        groups[page] = set().union(*(groups[key] for key in children))
    used = set().union(*(groups[k] for k in schema['themes']))
    review = set().union(*(groups[k] for k in schema['review'].values()))
    names = {Path(entries[key]['path']).stem: key for key in [*schema['themes'], *schema['keywords'], *schema['review'].values()]}
    def counts(line, page):
        match = WIKI.search(line)
        if not match:
            return line
        key = names.get(Path(match[1].partition('|')[0]).stem)
        if key:
            count = len(groups[key] & groups[page]) if '交叉材料' in line else len(groups[key])
            line = re.sub(r'(?<=交叉材料 )\d+|\d+(?= 篇)', str(count), line)
        return line

    stamps = state.setdefault('index_stamps', {})
    for page in [*schema['keywords'], *schema['review'].values(), *schema['themes'], schema['overview']]:
        entry = entries[page]
        row = rows[page]
        body = row['body']
        is_summary = page in schema['themes'] or page == schema['overview']
        def fingerprint():
            members = sorted((k, entries[k]['path'], entries[k]['title'], rows[k]['source_label'])
                             for k in groups[page]) if not is_summary else [
                                 (key, sorted(groups[key])) for key in sorted(groups)]
            return hashlib.sha256(repr((state['notes'][page]['app_hash'], members)).encode()).hexdigest()
        if stamps.get(page) == fingerprint():
            continue
        if is_summary:
            new = ''.join(counts(line, page) for line in body.splitlines(keepends=True))
            new = re.sub(r'现有 \d+ 篇来源笔记中，\d+ 篇进入问题索引；\d+ 篇', f'现有 {len(used | review)} 篇来源笔记中，{len(used)} 篇进入问题索引；{len(review)} 篇', new)
        else:
            sources = defaultdict(list)
            for key in groups[page]:
                target = entries[key]['path'].removesuffix('.md')
                label = entries[key]['title']
                sources[rows[key]['source_label']].append(f'- [[{target}|{label}]]')
            listing = '\n\n'.join('## ' + name + '\n\n' + '\n'.join(sorted(lines)) for name, lines in sorted(sources.items()))
            block = START + '\n' + listing + '\n' + END
            if START in body and END in body:
                old_block = body[body.index(START):body.index(END) + len(END)]
                saved = state.setdefault('index_blocks', {}).get(page)
                if saved and old_block != block and hashlib.sha256(old_block.encode()).hexdigest() != saved:
                    raise ValueError('问题索引清单已被编辑，请保留编辑后再更新：' + row['title'])
                new = body[:body.index(START)] + block + body[body.index(END) + len(END):]
            else:
                # Adopt only the historical generated list. Preserve introductions and footers.
                match = re.search(r'^## .+?(?=^---\s*$|^返回 \[\[|\Z)', body, re.M | re.S)
                if not match or any(line and not line.startswith(('## ', '- [[')) for line in match[0].splitlines()):
                    raise ValueError('索引清单含未识别的人工内容：' + row['title'])
                new = body[:match.start()] + block + '\n\n' + body[match.end():]
            state.setdefault('index_blocks', {})[page] = hashlib.sha256(block.encode()).hexdigest()
            new = re.sub(r'共 \d+ 篇', f'共 {len(groups[page])} 篇', new, count=1)
        if new != body:
            path = shared.safe(shared.root / entry['path'])
            raw = path.read_text('utf-8')
            from .shared_notes import digest
            if digest(raw) != entry['raw_hash']:
                raise ValueError('索引在重建期间已被编辑')
            shared.save_text(row, row['title'], new)
            row = {**row, 'body': new}
            rendered = shared.render(row, {'front': shared.parse(raw)[0]})
            shared.archive(page, raw)
            shared.atomic(path, rendered, raw)
            shared.archive(page, rendered)
            state['notes'][page] = shared.entry(row, entry['path'], rendered)
        stamps[page] = fingerprint()
