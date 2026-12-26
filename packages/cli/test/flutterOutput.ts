import * as fs from 'fs';
import * as path from 'path';

/** What `flutter test integration_test -d flutter-tester` printed, or wrote with `--file-reporter json:` (`.events.jsonl`): Flutter 3.50.4, with other folders and addresses. */
export const fixture = (name: string): Buffer => fs.readFileSync(path.join(__dirname, 'fixtures', 'flutter-test', name));
