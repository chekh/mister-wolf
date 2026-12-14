// tests/setup.ts
// F16 (спека 2.1.0 §2.4): изоляция юзер-конфига — XDG_CONFIG_HOME в tmp выставляется
// ДО импортов тестируемого кода; тесты не должны трогать реальный ~/.config/wolf.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'wolf-test-xdg-'));

// Фаза A (REQ-A3): CLI/fork с sync BUSY-wait до ~15.7с держит spawnSync и vitest
// RPC молчащими; в тестах короткое окно — прод-дефолт (5с) не меняется.
process.env.WOLF_BUSY_TIMEOUT_MS ??= '1000';

/** Tmp-XDG этой тестовой сессии (для инвариант-тестов глобальной изоляции). */
export const TEST_XDG = process.env.XDG_CONFIG_HOME;
