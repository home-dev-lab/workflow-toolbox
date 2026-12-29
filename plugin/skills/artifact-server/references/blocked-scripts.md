# Pages whose scripts would be blocked

For files whose resolved target ends in `.html` or `.htm` (case-insensitive), `url` scans the UTF-8
HTML as text and exits 3 without printing a link when it finds scripts blocked by the policy the
server would send. It checks executable script tags (including inline modules), local script files,
scripts with an absolute address (including one that starts with two slashes and a host name), and inline `on...=` handlers on tags.
The advice gives `<!-- wt-artifact-server: rich -->` for blocked inline code or handlers, or
`<!-- wt-artifact-server: interactive -->` for trusted local script files. Absolute script addresses
are refused in every mode: put the code in the page. For a page already allowing inline scripts,
that is the only advice; otherwise it also suggests the `rich` first line. Replace the existing
first-line marker when changing mode: a later marker does not override the first one.
The command never changes the file or its mode. Read failures refuse the link and include the
system error code. `--allow-locked` prints the link anyway, preserving `--remote`, `--local` and
`--check`. Data scripts such as `type="application/json"`, HTML comments, escaped text, script-like
text inside `style`, `textarea` or `title`, and non-HTML targets do not trigger the script check.
This is a text scan, not a full HTML parser or a browser execution guarantee; malformed markup,
attribute entities and quoted `>` characters can differ from browser interpretation.
