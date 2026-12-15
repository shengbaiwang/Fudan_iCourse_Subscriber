"""Stable routing and publication rules for shared Markdown notes."""
import re

COURSES = '09 课程来源'
TALKS = '10 讲座来源'
REVIEW = '11 补录、事务与待核'
SUBJECTS = (
    ('语言、文学与艺术', '藏语|语言|文学|艺术|英语|绘画'),
    ('世界史与区域研究', '东北亚|内陆亚洲|北欧|世界|非洲|欧洲|大西洋|德国'),
    ('宗教与哲学思想', '哲学|宗教|神学|思想|赵汀阳'),
    ('社会与经济', '经济|金融|财政|社会学'),
    ('史学理论与方法', '史料|史学理论|研究方法'),
    ('专门史', '自然地理|科技|医学'),
    ('中国史', '中国|清代|近代中国|中华'),
)


def subject(label, kind='course'):
    fallback = '专门史' if kind == 'talk' else '待分类'
    return next((name for name, pattern in SUBJECTS if re.search(pattern, label)), fallback)


def status(row):
    if row['kind'] == 'personal':
        return 'ready'
    if row['title'].endswith(' · 录音待补'):
        return 'missing_audio'
    text = row['title'] + '\n' + row['body'][:600]
    if re.search(r'(?:录音|音频|转录|语音)(?:内容)?(?:缺失|无效|无法识别)|无有效(?:授课|教学|录音)内容', text) and (
            len(row['body']) < 650 or re.search(r'缺失|无效|无法生成', row['title'])):
        return 'missing_audio'
    return 'ready'


def missing_title(row):
    return ' · '.join(filter(None, [row['source_label'], row.get('lecture_date'), row['source_id'], '录音待补']))
