import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const packagesDir = join(process.cwd(), 'packages');

if (!existsSync(packagesDir)) {
  process.stdout.write('check-runtime-deps: no packages/ directory yet, skipping.\n');
  process.exit(0);
}

const failures = [];

for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const pkgJsonPath = join(packagesDir, entry.name, 'package.json');
  if (!existsSync(pkgJsonPath)) continue;

  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const deps = pkg.dependencies ? Object.keys(pkg.dependencies) : [];

  if (deps.length > 0) {
    failures.push(
      `${pkg.name ?? entry.name} has external runtime dependencies: ${deps.join(', ')}`,
    );
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    process.stderr.write(`ERROR: ${failure}\n`);
  }
  process.exit(1);
}

process.stdout.write('check-runtime-deps: all packages have zero external runtime dependencies.\n');
