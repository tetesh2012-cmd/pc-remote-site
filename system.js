// Системные действия: громкость, медиа, блокировка, сон, выключение, запуск программ, инфо о ПК.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isWindows } from './config.js';
import { pressKeys, powershell } from './screen.js';

function run(cmd, args) {
  if (!isWindows) throw new Error('Доступно только на Windows');
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

export const ACTIONS = {
  volume_up: async () => { for (let i = 0; i < 3; i++) await pressKeys('volumeup'); },
  volume_down: async () => { for (let i = 0; i < 3; i++) await pressKeys('volumedown'); },
  mute: () => pressKeys('mute'),
  play_pause: () => pressKeys('playpause'),
  next_track: () => pressKeys('next'),
  prev_track: () => pressKeys('prev'),
  show_desktop: () => pressKeys('win+d'),
  task_manager: () => pressKeys('ctrl+shift+escape'),
  lock: () => run('rundll32.exe', ['user32.dll,LockWorkStation']),
  monitor_off: () =>
    powershell(
      `(Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern int PostMessage(int h, int m, int w, int l);' -Name PcRemoteMon -Namespace W -PassThru)::PostMessage(0xFFFF, 0x0112, 0xF170, 2)`,
    ),
  sleep: () => run('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']),
  restart: () => run('shutdown.exe', ['/r', '/t', '5']),
  shutdown: () => run('shutdown.exe', ['/s', '/t', '5']),
  cancel_shutdown: () => run('shutdown.exe', ['/a']),
};

export const DANGEROUS = new Set(['sleep', 'restart', 'shutdown']);

export async function runAction(name) {
  const fn = ACTIONS[name];
  if (!fn) throw new Error('Неизвестное действие: ' + name);
  await fn();
}

export async function setVolume(percent) {
  // Ставит точную громкость через Windows Core Audio.
  const p = Math.max(0, Math.min(100, Number(percent))) / 100;
  await powershell(`
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume { int f(); int g(); int h(); int i(); int SetMasterVolumeLevelScalar(float fLevel, System.Guid pguidEventContext); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref System.Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int f(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
public class PcRemoteAudio {
  public static void Set(float v) {
    var e = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator; IMMDevice d; e.GetDefaultAudioEndpoint(0, 1, out d);
    IAudioEndpointVolume a; var id = typeof(IAudioEndpointVolume).GUID; d.Activate(ref id, 23, 0, out a);
    a.SetMasterVolumeLevelScalar(v, System.Guid.Empty);
  }
}
'@
[PcRemoteAudio]::Set(${p.toFixed(2)})`);
}

export function systemInfo() {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    uptimeMin: Math.round(os.uptime() / 60),
    cpu: cpus[0]?.model?.trim(),
    cores: cpus.length,
    load: os.loadavg()[0],
    memTotalGb: +(os.totalmem() / 2 ** 30).toFixed(1),
    memFreeGb: +(os.freemem() / 2 ** 30).toFixed(1),
  };
}

// Программы из меню «Пуск».
let appsCache = null;
export function listApps() {
  if (appsCache) return appsCache;
  if (!isWindows) return [];
  const dirs = [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft\\Windows\\Start Menu\\Programs'),
    path.join(process.env.APPDATA || '', 'Microsoft\\Windows\\Start Menu\\Programs'),
  ];
  const out = new Map();
  const walk = (dir, depth = 0) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walk(full, depth + 1);
      else if (/\.(lnk|url)$/i.test(e.name) && !/uninstall|удал|readme|help|справк/i.test(e.name)) {
        const name = e.name.replace(/\.(lnk|url)$/i, '');
        if (!out.has(name)) out.set(name, { name, path: full });
      }
    }
  };
  dirs.forEach((d) => walk(d));
  appsCache = [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  setTimeout(() => (appsCache = null), 5 * 60_000);
  return appsCache;
}

export function openPath(p) {
  if (!isWindows) throw new Error('Доступно только на Windows');
  if (!fs.existsSync(p)) throw new Error('Файл не найден');
  if (/["%]/.test(p)) throw new Error('Недопустимый путь');
  spawn('cmd.exe', ['/c', `start "" "${p}"`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
}
