"""Сборка сайта для GitHub Pages.

Берёт файл планера — самый свежий .html в корне репозитория (index.html или, например,
«Мой планер.html»), — подключает к нему облачный модуль и кладёт всё в _site/ как index.html.
Поэтому новый файл планера можно просто загружать в репозиторий как есть — вход и синхронизация
подключатся сами.
"""
import os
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
    print('Собрано из «%s», облачный модуль подключён (версия %s)' % (page, ver))


if __name__ == '__main__':
    main()
