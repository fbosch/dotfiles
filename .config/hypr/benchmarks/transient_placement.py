#!/usr/bin/env python3
"""Compare transient-placement builds in fresh private Hyprland sessions."""
import argparse
import json
import math
import os
import re
import select
import subprocess
import sys
import tempfile
import time
from pathlib import Path

CONFIG = Path(__file__).resolve().parents[1]
SANDBOX = CONFIG / 'tests/runtime/transient_placement_sandbox.py'


def measure(root, proc, fixture, call, lua, command):
    """Called only by the sandbox, after instance signature and PID verification."""
    mode = os.environ['TP_MODE']
    count = int(os.environ['TP_SAMPLES'])
    warmup = int(os.environ['TP_WARMUP'])
    # Linux MAKE_PROCESS_CPUCLOCK(pid, CPUCLOCK_SCHED) includes all compositor threads.
    clock = (~proc.pid << 3) | 2
    fifo = root / 'events'
    os.mkfifo(fifo, 0o600)
    rows, memory, reload_ms = [], [], []
    cpu_means = {}
    opens = 0

    def rss():
        status = Path(f'/proc/{proc.pid}/status').read_text()
        return int(next(line.split()[1] for line in status.splitlines() if line.startswith('VmRSS:')))

    def setup():
        # Apply identical early floating rules even in the unloaded and disabled controls.
        register = "function(r) return hl.plugin.transient_placement.configure(r) end"
        if mode == 'unloaded':
            register = 'function() return true end'
        elif mode == 'disabled':
            register = 'function() return hl.plugin.transient_placement.configure({}) end'
        lua(f"""package.path={json.dumps(str(CONFIG) + '/?.lua;')}..package.path
package.loaded['plugins.transient_placement']={{configure={register}}}
assert(require('rules.transient_placement').register())
hl.window_rule({{match={{title='^Bench-.*$'}},no_initial_focus=true}})
hl.window_rule({{match={{title='^Bench-(Float|Load.*)$'}},float=true}})
local f=assert(io.open({json.dumps(str(fifo))},'w'))
f:setvbuf('no')
hl.on('window.open',function(w) f:write(string.format('%s|%d|%d|%d|%d|%s\\n',w.initial_title,w.at.x,w.at.y,w.size.x,w.size.y,tostring(w.floating))) end)
hl.on('window.close',function() f:write('closed\\n') end)""")
        assert not call('configerrors')

    # Keep both ends open so reloads never block the compositor on a writer open.
    with os.fdopen(os.open(fifo, os.O_RDWR), 'rb', buffering=0) as events:
        def receive():
            if not select.select([events], [], [], 5)[0]:
                raise TimeoutError(f'No map/close event in {root}')
            # One command is outstanding and each event is a single write smaller than PIPE_BUF.
            data = events.read(4096)
            return time.monotonic_ns(), data.decode().strip()

        def present(title, app_id='bench', parent=None, size=(240, 140)):
            nonlocal opens
            command(action='open', title=title, app_id=app_id, parent=parent,
                    width=size[0], height=size[1], timed=True)
            if not select.select([fixture.stdout], [], [], 5)[0]:
                raise TimeoutError('No client timestamp')
            started = int(fixture.stdout.readline())
            ended, event = receive()
            name, *geometry = event.split('|')
            assert name == title and len(geometry) == 5, (title, event)
            opens += 1
            return (ended - started) / 1000, geometry

        def close(title):
            command(action='close', title=title)
            assert receive()[1] == 'closed'

        def batch(label, title, **kwargs):
            for _ in range(warmup):
                present(title, **kwargs)
                close(title)
            memory.append(rss())
            cpu_start = time.clock_gettime_ns(clock)
            for _ in range(count):
                elapsed, geometry = present(title, **kwargs)
                rows.append({'case': label, 'index': opens - 1, 'map_us': elapsed, 'geometry': geometry})
                close(title)
            cpu_means[label] = (time.clock_gettime_ns(clock) - cpu_start) / (1000 * count)
            memory.append(rss())

        for _ in range(3):
            start = time.monotonic_ns()
            call('reload')
            setup()
            reload_ms.append((time.monotonic_ns() - start) / 1e6)
        monitors = json.loads(call('-j', 'monitors'))
        idle_start = time.clock_gettime_ns(clock)
        time.sleep(0.5)
        idle_ms = (time.clock_gettime_ns(clock) - idle_start) / 1e6
        present('Parent-A', app_id='limo', size=(520, 380))
        batch('tiled', 'Bench-Tiled')
        batch('unmatched', 'Bench-Float')
        batch('declared', 'Bench-Declared', parent='Parent-A')
        batch('oversized', 'Bench-Large', parent='Parent-A', size=(700, 500))
        batch('fixed', 'Child-zen', parent='Parent-A')
        for i in range(100):
            present(f'Bench-Load{i}', size=(32, 32))
        assert len(json.loads(call('-j', 'clients'))) == 101
        batch('loaded', 'Bench-Declared', parent='Parent-A')
        for i in reversed(range(100)):
            close(f'Bench-Load{i}')
        owner = json.loads(call('-j', 'clients'))[0]['address']
        call('dispatch', f"hl.dsp.focus({{window='address:{owner}'}})")
        batch('inferred', 'Install Mod', app_id='limo')
        close('Parent-A')
        assert not json.loads(call('-j', 'clients'))
        assert not call('configerrors')
    result = {'mode': mode, 'plugin': os.environ['TEST_PLUGIN'], 'rows': rows, 'opens': opens,
              'cycle_cpu_us': cpu_means, 'warmup': warmup, 'samples': count,
              'rss_kib': memory, 'idle_cpu_ms_per_500ms': idle_ms, 'reload_setup_ms': reload_ms,
              'monitor': [monitors[0]['width'], monitors[0]['height']], 'version': call('version').splitlines()[0]}
    (root / 'samples.json').write_text(json.dumps(result))


def summarize(rows):
    summary = {}
    for case in sorted({row['case'] for row in rows}):
        group = [row for row in rows if row['case'] == case]
        metrics: dict[str, int | list[float]] = {'n': len(group)}
        for key in group[0].keys() - {'case', 'index', 'geometry'}:
            values = sorted(row[key] for row in group)
            metrics[key] = [round(values[math.ceil(q * len(values)) - 1], 3) for q in (0.5, 0.95, 0.99)]
        summary[case] = metrics
    return summary


def session(env, *args):
    process = subprocess.run([sys.executable, str(SANDBOX), *args], env=env,
                             stdout=subprocess.PIPE, text=True)
    if process.returncode or 'SANDBOX_STOPPED True' not in process.stdout:
        raise RuntimeError(f'Sandbox failed: {process.stdout}')
    return Path(process.stdout.splitlines()[0].removeprefix('ARTIFACTS '))


def check_parity(modes, output):
    results = {}
    for mode in ('baseline', 'candidate'):
        root = session(dict(os.environ, TEST_PLUGIN=str(modes[mode].resolve())))
        results[mode] = json.loads((root / 'results.json').read_text())
        (output / f'{mode}-geometry.json').write_text(json.dumps(results[mode], indent=2) + '\n')
    if not results['baseline'] or results['baseline'] != results['candidate']:
        raise RuntimeError(f'First or final placement differs: {output}')
    print('PASS identical placement in', len(results['baseline']), 'regression cases', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline', type=Path, required=True)
    parser.add_argument('--candidate', type=Path)
    parser.add_argument('--runs', type=int, default=3)
    parser.add_argument('--samples', type=int, default=100)
    parser.add_argument('--warmup', type=int, default=10)
    parser.add_argument('--profile', action='store_true', help='require TP_BENCHMARK builds')
    parser.add_argument('--controls', action='store_true', help='also run unloaded and disabled sessions')
    args = parser.parse_args()
    if min(args.runs, args.samples, args.warmup) < 1:
        parser.error('runs, samples and warmup must be positive')
    output = Path(tempfile.mkdtemp(prefix='tp-benchmark.'))
    print('RESULTS', output, flush=True)
    modes = {'baseline': args.baseline}
    if args.candidate:
        modes['candidate'] = args.candidate
    if args.controls:
        modes.update(unloaded=args.baseline, disabled=args.baseline)
    if args.candidate and not args.profile:
        check_parity(modes, output)
    sessions = {mode: [] for mode in modes}
    records = {mode: [] for mode in modes}
    for run in range(args.runs):
        pairs = {}
        order = list(modes) if run % 2 == 0 else list(reversed(modes))
        for mode in order:
            env = dict(os.environ, TEST_PLUGIN=str(modes[mode].resolve()), TP_MODE=mode,
                       TP_SAMPLES=str(args.samples), TP_WARMUP=str(args.warmup))
            root = session(env, '--benchmark')
            result = json.loads((root / 'samples.json').read_text())
            result['artifacts'] = str(root)
            samples = re.findall(rb'TP_NS (\d+) (\d+) (\d+) (\d+)', (root / 'compositor.log').read_bytes())
            if args.profile and mode != 'unloaded':
                if len(samples) != result['opens']:
                    raise RuntimeError(f'Expected {result["opens"]} callbacks, got {len(samples)} in {root}')
                for row in result['rows']:
                    for key, ns in zip(('callback_us', 'selection_us', 'geometry_us', 'to_open_us'), samples[row['index']], strict=True):
                        row[key] = int(ns) / 1000
            elif samples:
                raise RuntimeError('Instrumented plugin in unprofiled comparison')
            result['percentiles'] = summarize(result['rows'])
            (output / f'{mode}-{run}.json').write_text(json.dumps(result, indent=2) + '\n')
            pairs[mode] = (result['version'], result['monitor'], [(r['case'], r['geometry']) for r in result['rows']])
            records[mode].extend(result['rows'])
            sessions[mode].append({k: v for k, v in result.items() if k != 'rows'})
            print('PASS', mode, run, root, flush=True)
        for left, right in [('baseline', 'candidate'), ('unloaded', 'disabled')]:
            if right in pairs and pairs[left] != pairs[right]:
                raise RuntimeError(f'{left}/{right} geometry or environment changed in run {run}: {output}')
        if 'candidate' in pairs:
            print(f'PASS {len(pairs["baseline"][2])} identical measured openings in round {run}', flush=True)
    summary = {mode: summarize(rows) for mode, rows in records.items()}
    (output / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    (output / 'sessions.json').write_text(json.dumps(sessions, indent=2) + '\n')
    print('Summary metrics are p50/p95/p99 in microseconds', flush=True)


if __name__ == '__main__':
    main()
