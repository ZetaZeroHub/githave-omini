"""Build and inspect a local VSIX using installed TypeScript and Python's standard library."""
import hashlib
import json
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parents[1]
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / 'dist').resolve()
OUT.mkdir(exist_ok=True, parents=True)
config = json.loads((ROOT / 'package.json').read_text())
version = config['version']
if not re.fullmatch(r'\d+\.\d+\.\d+', version):
    raise ValueError('Invalid version')
if (config['publisher'], config['name']) != ('zetazerohub', 'githave-vscode'):
    raise ValueError('Unexpected extension identity')
if any(item.get('default') for key, item in config['contributes']['configuration']['properties'].items()
       if key.lower().endswith(('apikey', 'password', 'token'))):
    raise ValueError('Non-empty credential default')
archive = OUT / f"githave-vscode-{version}.vsix"
manifest = f'''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{config['name']}" Version="{version}" Publisher="{config['publisher']}"/>
    <DisplayName>{escape(config['displayName'])}</DisplayName>
    <Description xml:space="preserve">{escape(config['description'])}</Description>
    <Categories>{escape(','.join(config['categories']))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{config['engines']['vscode']}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="{config['repository']['url']}"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Getstarted" Value="{config['homepage']}"/>
    </Properties>
    <Icon>extension/media/logo.png</Icon>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/logo.png" Addressable="true"/>
  </Assets>
</PackageManifest>'''
types = '''<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>'''
files = {'[Content_Types].xml': types.encode(), 'extension.vsixmanifest': manifest.encode()}
for name in ['package.json', 'README.md', 'CHANGELOG.md', 'media/logo.png']:
    file = ROOT / name
    if file.is_symlink() or not file.resolve().is_relative_to(ROOT):
        raise ValueError('Unexpected file link')
    files['extension/' + name] = file.read_bytes()

with tempfile.TemporaryDirectory(prefix='vsix-', dir=OUT) as tmp:
    build = Path(tmp) / 'out'
    subprocess.run(['node', 'node_modules/typescript/bin/tsc', '-p', '.', '--outDir', build,
                    '--sourceMap', 'false', '--noEmitOnError'], cwd=ROOT, check=True)
    # Include only the runtime module graph reachable from the entry point.
    pending = [build / 'extension.js']
    while pending:
        file = pending.pop().resolve()
        name = 'extension/out/' + file.relative_to(build.resolve()).as_posix()
        if name in files:
            continue
        if '/test/' in name or file.suffix != '.js':
            raise ValueError('Unexpected runtime module ' + name)
        source = file.read_text()
        files[name] = source.encode()
        for module in re.findall(r"""\brequire\(["']([^"']+)["']\)""", source):
            if module.startswith('.'):
                pending.append(file.parent / (module + '.js'))
            elif module not in ('vscode', 'path', 'fs', 'child_process', 'node:crypto'):
                raise ValueError('Unreviewed runtime dependency ' + module)
    forbidden = re.compile(rb'(/Users/|/Volumes/|[A-Za-z]:\\\\Users\\\\|-----BEGIN [^\n]+PRIVATE KEY|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[0-9a-zA-Z_-]{16,}|AKIA[0-9A-Z]{16}|sourceMappingURL=|githave-omini["\x27])')
    for name, raw in files.items():
        if not name.endswith('.png') and forbidden.search(raw):
            raise ValueError('Inspect private or build-only content in ' + name)
    staged = Path(tmp) / archive.name
    with zipfile.ZipFile(staged, 'w') as package:
        for name, raw in sorted(files.items()):
            item = zipfile.ZipInfo(name)
            item.external_attr = 0o100644 << 16
            package.writestr(item, raw, compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(staged) as package:
        if package.testzip() is not None or sorted(package.namelist()) != sorted(files):
            raise ValueError('VSIX integrity check failed')
        ET.fromstring(package.read('[Content_Types].xml'))
        for asset in ET.fromstring(package.read('extension.vsixmanifest')).findall('.//{*}Asset'):
            if asset.attrib['Path'] not in files:
                raise ValueError('Missing asset')
    digest = hashlib.sha256(staged.read_bytes()).hexdigest()
    if archive.exists() and archive.read_bytes() != staged.read_bytes():
        raise FileExistsError('Choose a fresh output folder for a different artifact')
    if not archive.exists():
        staged.rename(archive)
    print(archive.name, archive.stat().st_size, 'bytes,', len(files), 'files, SHA-256', digest)
