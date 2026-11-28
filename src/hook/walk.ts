import { forEachChild, parse } from 'unbash';
import type { Command, SyntaxNode, Word, WordPart } from 'unbash';
import type { CommandWord } from './program.js';

export const MAX_NESTING = 50;

export interface SimpleCommand {
  /** The command's name and argument words, in order, without its leading assignments. */
  words: CommandWord[];
  /** It has a leading variable assignment. */
  assigns: boolean;
  /** It has a redirection. */
  redirects: boolean;
  /** It sits inside a command substitution or a process substitution. */
  substituted: boolean;
  /** The nesting depth it was found at, counted as the rules below say. */
  depth: number;
}

export type Walk =
  | { parsed: false }
  | {
      parsed: true;
      /** Every simple command, in source order. */
      commands: SimpleCommand[];
      /** The whole source is one simple command, with nothing around it. */
      sole: boolean;
      /** Some part was nested deeper than MAX_NESTING and was not read. */
      tooDeep: boolean;
    };

/** Node types that open a level of nesting. */
const NESTING_TYPES: ReadonlySet<string> = new Set([
  'Subshell',
  'BraceGroup',
  'If',
  'For',
  'ArithmeticFor',
  'Select',
  'While',
  'Case',
  'Function',
  'Coproc',
  'CommandExpansion',
  'ArithmeticCommandExpansion',
  'ProcessSubstitution'
]);

const SUBSTITUTION_TYPES: ReadonlySet<string> = new Set([
  'CommandExpansion',
  'ArithmeticCommandExpansion',
  'ProcessSubstitution'
]);

class Unparsed extends Error {}

interface Found {
  /** Where the command's name starts, which orders the commands. */
  at: number;
  command: SimpleCommand;
}

function isLiteral(word: Word): boolean {
  if (!word.parts) return true;
  return word.parts.every((part) => {
    switch (part.type) {
      case 'Literal':
      case 'SingleQuoted':
      case 'AnsiCQuoted':
        return true;
      case 'DoubleQuoted':
        return part.parts.every((child) => child.type === 'Literal');
      default:
        return false;
    }
  });
}

const baseName = (literal: string): string => literal.slice(literal.lastIndexOf('/') + 1);

/** A run of written text, or null for an expansion, a command substitution or a glob. */
type Piece = string | null;

function pieces(parts: readonly WordPart[]): Piece[] {
  return parts.flatMap((part): Piece[] => {
    switch (part.type) {
      case 'Literal':
      case 'SingleQuoted':
      case 'AnsiCQuoted':
        return [part.value];
      case 'DoubleQuoted':
      case 'LocaleString':
        return part.parts.map((child) => (child.type === 'Literal' ? child.value : null));
      default:
        return [null];
    }
  });
}

/** The part of the word after its last written `/`, or null when that part is not written out. */
function writtenName(parts: readonly WordPart[]): string | null {
  let name: string | null = '';
  for (const piece of pieces(parts)) {
    if (piece === null) {
      name = null;
      continue;
    }
    const slash = piece.lastIndexOf('/');
    if (slash >= 0) name = piece.slice(slash + 1);
    else if (name !== null) name += piece;
  }
  return name;
}

/** `Word.value` removes quotes and escapes and keeps each expansion's raw text, for every part
 *  type the parser gives, so a parsed word's text is always recovered. */
function commandWord(word: Word): CommandWord {
  if (isLiteral(word)) {
    return { raw: word.text, literal: word.value, name: baseName(word.value), text: word.value };
  }
  return { raw: word.text, literal: null, name: writtenName(word.parts ?? []), text: word.value };
}

function simpleCommand(
  command: Command,
  name: Word,
  depth: number,
  substituted: boolean
): SimpleCommand {
  const words = [commandWord(name)];
  for (const arg of command.args) {
    // The parser reports an assignment among the arguments as a plain word or an Assignment.
    words.push(
      arg.type === 'Assignment'
        ? { raw: arg.text, literal: arg.text, name: baseName(arg.text), text: arg.text }
        : commandWord(arg)
    );
  }
  return {
    words,
    assigns: command.prefix.some((part) => part.type === 'Assignment'),
    redirects: command.redirects.length > 0,
    substituted,
    depth
  };
}

export function walkCommand(source: string, depth = 0): Walk {
  let root;
  try {
    root = parse(source);
  } catch {
    return { parsed: false };
  }

  const found: Found[] = [];
  let tooDeep = false;

  const visit = (node: SyntaxNode, level: number, substituted: boolean): void => {
    if ('errors' in node && node.errors && node.errors.length > 0) throw new Unparsed();
    let inner = level;
    let inSubstitution = substituted;
    if (NESTING_TYPES.has(node.type)) {
      inner = level + 1;
      if (inner > MAX_NESTING) {
        tooDeep = true;
        return;
      }
      if (SUBSTITUTION_TYPES.has(node.type)) inSubstitution = true;
    }
    if (node.type === 'Command' && node.name) {
      found.push({
        at: node.name.pos,
        command: simpleCommand(node, node.name, level, substituted)
      });
    }
    forEachChild(node, (child) => visit(child, inner, inSubstitution));
  };

  try {
    visit(root, depth, false);
  } catch (error) {
    if (error instanceof Unparsed) return { parsed: false };
    throw error;
  }

  found.sort((a, b) => a.at - b.at);
  const only = root.commands.length === 1 ? root.commands[0] : undefined;
  return {
    parsed: true,
    commands: found.map((f) => f.command),
    sole: only !== undefined && !only.background && only.command.type === 'Command',
    tooDeep
  };
}
