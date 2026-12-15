#!/usr/bin/env python3
"""Regenerates mail.html (the installable TOP Mail app) from admin.html. Run it after changing admin.html:
    python3 scripts/build-mail.py
mail.html is the same page in "mail mode": only the mailbox, no Customers / Products / Proformas / Invoices."""
import pathlib, re, sys
root = pathlib.Path(__file__).resolve().parent.parent
s = (root / 'admin.html').read_text()

def sub(old, new, count=1):
    global s
    if s.count(old) != count:
        sys.exit(f'build-mail: expected {count} x {old!r}, found {s.count(old)}')
    s = s.replace(old, new)

sub('<title>Inbox | TOP Supplies &amp; Infrastructures</title>', '<title>Mail | TOP Supplies &amp; Infrastructures</title>')
sub('<meta name="viewport" content="width=device-width, initial-scale=1">', '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">')
sub('<link rel="icon" href="assets/img/favicon.svg" type="image/svg+xml">',
    '<link rel="icon" href="assets/img/favicon.svg" type="image/svg+xml">\n'
    '<link rel="manifest" href="/manifest.webmanifest">\n'
    '<link rel="apple-touch-icon" href="/assets/img/mail-180.png">\n'
    '<meta name="mobile-web-app-capable" content="yes">\n'
    '<meta name="apple-mobile-web-app-capable" content="yes">\n'
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\n'
    '<meta name="apple-mobile-web-app-title" content="TOP Mail">')
sub('<body class="adm">', '<body class="adm adm-mailmode">')
sub('<span class="adm-title" id="adm-title">Inbox</span>', '<span class="adm-title" id="adm-title">Mail</span>')
# the business sections are not part of the mail app
s = re.sub(r'  <section class="adm-data" id="view-(customers|products|proformas|invoices)"[^\n]*</section>\n', '', s)
sub('<script src="assets/js/admin-data.js"></script>\n<script src="assets/js/admin-docs.js"></script>\n<div id="print-doc" aria-hidden="true"></div>', '')
(root / 'mail.html').write_text(s)
print('wrote mail.html')
