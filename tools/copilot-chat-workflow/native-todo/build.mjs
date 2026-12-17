import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const output = join(root, `${pkg.name}-${pkg.version}.vsix`);
const stage = mkdtempSync(join(tmpdir(), 'sf-native-todo-'));
try {
  mkdirSync(join(stage, 'extension'));
  const files = ['package.json', 'extension.js', 'README.md'].map(name => {
    const entry = 'extension/' + name;
    copyFileSync(join(root, name), join(stage, entry));
    return entry;
  });
  writeFileSync(join(stage, 'extension.vsixmanifest'), `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}" />
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${pkg.engines.vscode}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>`);
  writeFileSync(join(stage, '[Content_Types].xml'), `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="md" ContentType="text/markdown" />
</Types>`);
  files.push('extension.vsixmanifest', '[Content_Types].xml');
  // Windows ships bsdtar, which selects ZIP format from the .zip suffix.
  const win = process.platform === 'win32';
  const args = win ? ['-a', '-cf', 'package.zip'] : ['-X', '-q', 'package.zip'];
  execFileSync(win ? 'tar.exe' : 'zip', [...args, ...files], { cwd: stage });
  copyFileSync(join(stage, 'package.zip'), output);
  console.log(output);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
