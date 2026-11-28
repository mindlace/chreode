import { describe, expect, it } from 'vitest';
import { walkCommand, type SimpleCommand } from './walk.js';

function commandsOf(source: string, depth?: number): SimpleCommand[] {
  const walk = walkCommand(source, depth);
  if (!walk.parsed) throw new Error(`not parsed: ${source}`);
  return walk.commands;
}

function names(source: string): (string | null)[] {
  return commandsOf(source).map((c) => c.words[0].literal);
}

function sole(source: string): boolean {
  const walk = walkCommand(source);
  if (!walk.parsed) throw new Error(`not parsed: ${source}`);
  return walk.sole;
}

describe('walkCommand', () => {
  it.each([
    ['a; b', ['a', 'b']],
    ['a\nb', ['a', 'b']],
    ['a && b || c', ['a', 'b', 'c']],
    ['a | b', ['a', 'b']],
    ['(a; b)', ['a', 'b']],
    ['{ a; b; }', ['a', 'b']],
    ['if a; then b; elif c; then d; else e; fi', ['a', 'b', 'c', 'd', 'e']],
    ['for x in 1 2; do a; done', ['a']],
    ['while a; do b; done', ['a', 'b']],
    ['until a; do b; done', ['a', 'b']],
    ['case $x in y) a ;; *) b ;; esac', ['a', 'b']],
    ['f() { a; }', ['a']],
    ['! a', ['a']],
    ['time a', ['a']],
    ['a &', ['a']],
    ['echo $(a)', ['echo', 'a']],
    ['echo `a`', ['echo', 'a']],
    ['echo "x $(a) y"', ['echo', 'a']],
    ['X=$(a) b', ['a', 'b']],
    ['X=$(a)', ['a']],
    ['diff <(a) <(b)', ['diff', 'a', 'b']],
    ['a > $(b)', ['a', 'b']],
    ['for x in $(a); do b; done', ['a', 'b']],
    ['[[ -n $(a) ]]', ['a']],
    ['cat <<EOF\nvitest\nEOF', ['cat']],
    ['', []]
  ])('walkCommand(%j) collects %j', (source, expected) => {
    expect(names(source)).toEqual(expected);
  });

  it('gives the words, assignments and redirections of a command', () => {
    const [command] = commandsOf('FOO=1 vitest run --x');
    expect(command.words.map((w) => w.raw)).toEqual(['vitest', 'run', '--x']);
    expect(command.assigns).toBe(true);
    expect(command.redirects).toBe(false);
  });

  it('treats an assignment among the arguments as a literal word', () => {
    const [command] = commandsOf('env FOO=1 tsc');
    expect(command.words).toEqual([
      { raw: 'env', literal: 'env', name: 'env', text: 'env' },
      { raw: 'FOO=1', literal: 'FOO=1', name: 'FOO=1', text: 'FOO=1' },
      { raw: 'tsc', literal: 'tsc', name: 'tsc', text: 'tsc' }
    ]);
    expect(command.assigns).toBe(false);
  });

  it.each([`'vitest' run`, `"vitest" run`, 'vi\\test run'])(
    'reads %j as the literal vitest',
    (source) => {
      expect(commandsOf(source)[0].words[0].literal).toBe('vitest');
    }
  );

  it.each(['$CMD', '"$CMD"', '${CMD}', '$(which vitest)', '"vi$X"', 'vi*'])(
    'gives %j no literal',
    (source) => {
      expect(commandsOf(source)[0].words[0].literal).toBeNull();
    }
  );

  it.each([
    ['vitest', 'vitest'],
    ['./node_modules/.bin/vitest', 'vitest'],
    [`'vitest'`, 'vitest'],
    ['$HOME/bin/tool', 'tool'],
    ['"$HOME/.cargo/bin/cargo"', 'cargo'],
    ['"${CLAUDE_PLUGIN_ROOT}/scripts/x.sh"', 'x.sh'],
    ['"$ROOT/node_modules/.bin/vitest"', 'vitest'],
    ['$(pwd)/bin/tsc', 'tsc'],
    ['a/$(x)/b', 'b'],
    [`$'./bin/tsc'`, 'tsc'],
    ['./bin/$TOOL', null],
    ['${X}tool', null],
    ['./scripts/*.sh', null],
    ['./bin/vi?', null],
    ['./bin/{a,b}', null],
    ['$CMD', null],
    ['"$CMD"', null],
    ['$DIR', null],
    ['$(which vitest)', null],
    ['"vi$X"', null]
  ])('gives %j the name %j', (source, name) => {
    expect(commandsOf(source)[0].words[0].name).toBe(name);
  });

  it.each([
    ['bash -c "cd $DIR && ls"', 'cd $DIR && ls'],
    [`bash -c 'a b'`, 'a b'],
    ['bash -c "x $(date) y"', 'x $(date) y'],
    ['bash -c "$X"', '$X'],
    ['bash -c $X', '$X'],
    ['bash -c ./scripts/*.sh', './scripts/*.sh'],
    ['bash -c "a\\"b"', 'a"b'],
    ['bash -c "\\$X"', '$X'],
    [`bash -c "'"$X"'"`, `'$X'`],
    ['bash -c "\\\\$X"', '\\$X']
  ])('gives the -c argument of %j the text %j', (source, text) => {
    expect(commandsOf(source)[0].words[2].text).toBe(text);
  });

  it('gives a plain literal its literal as text', () => {
    expect(commandsOf(`'vitest run'`)[0].words[0]).toEqual({
      raw: `'vitest run'`,
      literal: 'vitest run',
      name: 'vitest run',
      text: 'vitest run'
    });
  });

  it('keeps the raw text of a quoted word', () => {
    expect(commandsOf(`'vitest' run`)[0].words[0].raw).toBe(`'vitest'`);
  });

  it.each(['tsc > out.txt', 'tsc 2>&1', '> out.txt tsc'])(
    'sees the redirection in %j',
    (source) => {
      expect(commandsOf(source)[0].redirects).toBe(true);
    }
  );

  it('counts depth', () => {
    const depths = commandsOf('a; (b; echo $(c))').map((c) => [c.words[0].raw, c.depth]);
    expect(depths).toEqual([
      ['a', 0],
      ['b', 1],
      ['echo', 1],
      ['c', 2]
    ]);
    expect(commandsOf('a', 7)[0].depth).toBe(7);
  });

  it('marks commands inside substitutions', () => {
    const echo = commandsOf('echo $(a)').map((c) => c.substituted);
    expect(echo).toEqual([false, true]);
    expect(commandsOf('diff <(a) x').map((c) => c.substituted)).toEqual([false, true]);
  });

  it('marks a command substitution inside arithmetic as substituted and nested', () => {
    const commands = commandsOf('echo $(( $(a) + 1 ))');
    const a = commands.find((c) => c.words[0].literal === 'a');
    expect(a).toMatchObject({ substituted: true, depth: 1 });
  });

  it.each(['tsc --noEmit', 'FOO=1 tsc', 'tsc > x'])('%j is a sole command', (source) => {
    expect(sole(source)).toBe(true);
  });

  it.each([
    'a; b',
    'a && b',
    'a | b',
    '(a)',
    '{ a; }',
    'if a; then b; fi',
    '! a',
    'time a',
    'a &',
    ''
  ])('%j is not a sole command', (source) => {
    expect(sole(source)).toBe(false);
  });

  it.each(['if true; then', 'echo $(if true; then)', 'echo "abc', "echo 'abc"])(
    'does not parse %j',
    (source) => {
      expect(walkCommand(source)).toEqual({ parsed: false });
    }
  );

  describe('nesting', () => {
    const nest = (n: number) => 'echo $('.repeat(n) + 'a' + ')'.repeat(n);

    it('reads to MAX_NESTING', () => {
      const walk = walkCommand(nest(50));
      expect(walk).toMatchObject({ parsed: true, tooDeep: false });
      if (walk.parsed) expect(walk.commands.map((c) => c.words[0].raw)).toContain('a');
    });

    it('stops past MAX_NESTING', () => {
      expect(walkCommand(nest(51))).toMatchObject({ parsed: true, tooDeep: true });
    });

    it('counts from the starting depth', () => {
      expect(walkCommand(nest(1), 50)).toMatchObject({ parsed: true, tooDeep: true });
    });

    it('does not count a chain of commands as nesting', () => {
      const walk = walkCommand(Array(60).fill('a').join(' && '));
      expect(walk).toMatchObject({ parsed: true, tooDeep: false });
      if (walk.parsed) expect(walk.commands).toHaveLength(60);
    });
  });
});
