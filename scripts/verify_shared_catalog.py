"""Read-only cross-check of independent SQLite, Markdown and manifest views."""
from collections import defaultdict
import posixpath
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit

from local_web.shared_notes import content_hash, digest
from local_web.problem_index import WIKI


def verify(shared):
    state = shared.state
    active = {k: v for k, v in state['notes'].items() if not v.get('deleted')}
    folders, files = shared.scan()
    rows = shared.rows()
    problems = []
    def check(condition, message):
        if not condition:
            problems.append(message)
    check(set(active) == {f['id'] for f in files.values()}, '文件身份集合有差异')
    paths = shared.folder_paths(shared.library.metadata()['folders'])
    check(dict((v,k) for k,v in paths.items() if k) == folders, '目录标记与主库不同')
    check({k:v for k,v in paths.items() if k} == state['folders'], '目录索引与主库不同')
    for path in folders:
        check(any(f.startswith(path+'/') for f in files), '空目录 '+path)
    for course, folder in state['course_folders'].items():
        check(paths.get(folder, '').startswith('09 课程来源/'), '裸课程目录 '+course)
    by_stem = defaultdict(list)
    for path in files:
        by_stem[Path(path).stem].append(path)
    schema = state['problem_index']
    source_ids = {key for key in active if not key.startswith('personal:')}
    edges = defaultdict(set)
    for path, file in files.items():
        key = file['id']
        row, e, front = rows[key], active[key], file['front']
        check(path == e['path'] and digest(file['raw']) == e['raw_hash'] and content_hash(row) == e['app_hash']
              and row['body'] == file['body'], '内容哈希 '+key)
        parent = path.rpartition('/')[0]
        check(paths[row['folder_id']] == parent and row['folder_id'] == e['folder_id'], '主库位置 '+key)
        check(set(['course','category','topics','status']) <= front.keys() and isinstance(front['topics'],list)
              and front['status'] in ('ready','admin','missing_audio'), '属性 '+key)
        if key in source_ids:
            prefix = '11 补录、事务与待核/' if front['status']=='missing_audio' else ('09 课程来源/' if key.startswith('course:') else '10 讲座来源/')
            check(path.startswith(prefix), '路由 '+path)
        for a,b in [('《','》'),('“','”'),('（','）')]:
            check(Path(path).stem.count(a)==Path(path).stem.count(b), '标点 '+path)
        text = re.sub(r'```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`','',file['body'])
        for m in WIKI.finditer(text):
            target = m[1].partition('|')[0].partition('#')[0]
            if not target:
                continue
            resolved = next((c for c in [target+'.md',posixpath.normpath(posixpath.join(parent,target))+'.md'] if c in files), None)
            if not resolved and len(by_stem[target]) == 1:
                resolved = by_stem[target][0]
            if resolved:
                edges[key].add(files[resolved]['id'])
            else:
                check((shared.root/parent/target).is_file() or (shared.root/target).is_file(), f'双链 {path} -> {target}')
        for m in re.finditer(r'!?\[[^\]\n]*\]\(([^\s)]+)\)',text):
            target = unquote(m[1].partition('#')[0]).strip('<>')
            if target and not urlsplit(target).scheme:
                check((shared.root/parent/target).is_file(), f'Markdown {path} -> {target}')
    groups = {}
    for key in [*schema['keywords'],*schema['review'].values()]:
        groups[key] = edges[key] & source_ids
        check(re.search(r'共 '+str(len(groups[key]))+r' 篇', rows[key]['body']), '子索引统计 '+rows[key]['title'])
    for key, children in schema['themes'].items():
        groups[key] = set.union(*(groups[c] for c in children))
    for key in [*schema['themes'],schema['overview']]:
        for line in rows[key]['body'].splitlines():
            link = WIKI.search(line)
            count = re.search(r'(\d+) 篇', line)
            if link and count:
                target = link[1].split('|')[0]
                candidates = [k for k in groups if target in (Path(active[k]['path']).stem,active[k]['path'][:-3])]
                check(len(candidates)==1, '统计目标 '+line)
                if candidates:
                    group = groups[candidates[0]]
                    expected = len(group & groups[key]) if '交叉材料' in line else len(group)
                    check(expected==int(count[1]), '入口统计 '+line)
    covered = set().union(*groups.values())
    research = set().union(*(groups[key] for key in schema['themes']))
    review = set().union(*(groups[key] for key in schema['review'].values()))
    check(covered==source_ids, '未索引来源 '+str(source_ids-covered))
    check(f'现有 {len(source_ids)} 篇来源笔记中，{len(research)} 篇进入问题索引；{len(review)} 篇' in rows[schema['overview']]['body'], '总览统计')
    if problems:
        raise ValueError('\n'.join(problems))
    return {'active':len(active),'sources':len(source_ids),'questions':len(schema['keywords']),
            'indexed':len(research),'review':len(review),'errors':0}


def acceptance(shared):
    def snapshot():
        _, files = shared.scan()
        return {item['id']: (path, digest(item['raw']), (shared.root/path).stat().st_mtime_ns)
                for path, item in files.items()}
    result = []
    for _ in range(2):
        before = snapshot()
        generation = shared.generation
        shared.reconcile()
        after = snapshot()
        common = before.keys() & after.keys()
        result.append({'moves': sum(before[k][0] != after[k][0] for k in common),
                       'rewrites': sum(before[k][1:] != after[k][1:] for k in common),
                       'created': len(after.keys()-before.keys()), 'removed':len(before.keys()-after.keys()),
                       'conflicts':len(shared.conflicts), 'manifest_writes':shared.generation-generation})
    if any(result[-1].values()) or any(run['conflicts'] for run in result):
        raise ValueError('同步未达到幂等：' + str(result))
    return {**verify(shared), 'sync': result}
