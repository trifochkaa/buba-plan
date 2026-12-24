"""Сборка сайта для GitHub Pages.

Берёт файл планера — самый свежий .html в корне репозитория (index.html или, например,
«Мой планер.html»), — подключает к нему облачный модуль и кладёт всё в _site/ как index.html.
Поэтому новый файл планера можно просто загружать в репозиторий как есть — вход и синхронизация
подключатся сами.
"""
import json
import os
import urllib.request
import xml.etree.ElementTree as ET
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, '_site')
SKIP = {'.git', '.github', '_site', 'firestore.rules', 'CLOUD.md'}
MARK_START, MARK_END = '<!-- bubacloud -->', '<!-- /bubacloud -->'


def pick_page():
    """Планер — самый свежий по истории git .html-файл в корне (index.html или, например, «Мой планер.html»)."""
    pages = [f for f in os.listdir(ROOT) if f.lower().endswith('.html')]
    if not pages:
        sys.exit('В корне репозитория нет .html-файла планера.')

    def changed(f):
        try:
            out = subprocess.run(['git', 'log', '-1', '--format=%ct', '--', f], cwd=ROOT,
                                 capture_output=True, text=True).stdout.strip()
            return int(out or 0)
        except Exception:
            return 0
    return max(pages, key=lambda f: (changed(f), f == 'index.html'))


SIGNS = ['aries', 'taurus', 'gemini', 'cancer', 'leo', 'virgo', 'libra', 'scorpio',
         'sagittarius', 'capricorn', 'aquarius', 'pisces']


def horoscope():
    """Ежедневный гороскоп (ignio.com, общий) → _site/horoscope.json: {upd, days: {YYYY-MM-DD: {знак: текст}}}."""
    try:
        req = urllib.request.Request('https://ignio.com/r/export/utf/xml/daily/com.xml',
                                     headers={'User-Agent': 'Mozilla/5.0 (buba-plan build)'})
        root = ET.fromstring(urllib.request.urlopen(req, timeout=30).read())
        dates = root.find('date').attrib
        days = {}
        for key, val in dates.items():
            d, m, y = val.strip().split('.')
            iso = '%s-%s-%s' % (y, m.zfill(2), d.zfill(2))
            day = {}
            for z in SIGNS:
                el = root.find(z)
                t = el.find(key) if el is not None else None
                if t is not None and (t.text or '').strip():
                    day[z] = ' '.join(t.text.split())
            if day:
                days[iso] = day
        if not days:
            raise ValueError('пустой ответ')
        import datetime
        json.dump({'upd': datetime.datetime.utcnow().isoformat() + 'Z', 'src': 'ignio.com', 'days': days},
                  open(os.path.join(OUT, 'horoscope.json'), 'w', encoding='utf-8'), ensure_ascii=False)
        print('Гороскоп: дни', ', '.join(sorted(days)))
    except Exception as e:  # сайт публикуется и без гороскопа
        print('Гороскоп не загружен:', e)


def main():
    page = pick_page()
    ver = (os.environ.get('GITHUB_SHA') or 'dev')[:10]
    shutil.rmtree(OUT, ignore_errors=True)
    os.makedirs(OUT)
    for name in os.listdir(ROOT):
        if name in SKIP or name.lower().endswith('.html'):
            continue
        src = os.path.join(ROOT, name)
        (shutil.copytree if os.path.isdir(src) else shutil.copy2)(src, os.path.join(OUT, name))

    html = open(os.path.join(ROOT, page), encoding='utf-8').read()
    html = re.sub(re.escape(MARK_START) + '.*?' + re.escape(MARK_END) + r'\n?', '', html, flags=re.S)
    tag = ('%s<script src="cloud/config.js?v=%s"></script><script src="cloud/cloud.js?v=%s"></script>%s\n'
           % (MARK_START, ver, ver, MARK_END))
    m = re.search(r'<head[^>]*>', html, flags=re.I)
    if not m:
        sys.exit('В %s нет тега <head>' % page)
    html = html[:m.end()] + '\n' + tag + html[m.end():]
    open(os.path.join(OUT, 'index.html'), 'w', encoding='utf-8').write(html)
    open(os.path.join(OUT, '.nojekyll'), 'w').close()
    horoscope()
    print('Собрано из «%s», облачный модуль подключён (версия %s)' % (page, ver))


if __name__ == '__main__':
    main()
