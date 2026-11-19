declare module 'bncode' {
  import { Duplex } from 'node:stream';

  export function encode(data: unknown): string;
  export function decode(data: Buffer | string): unknown;
  export class Stream extends Duplex {}
}

declare module 'chai' {
  interface Assertion {
    to: Assertion;
    be: Assertion;
    not: Assertion;
    have: Assertion;
    deep: Assertion;
    true: Assertion;
    false: Assertion;
    null: Assertion;
    undefined: Assertion;
    equal(value: unknown): Assertion;
    a(type: string): Assertion;
    an(type: string): Assertion;
    greaterThan(value: number): Assertion;
    property(name: string): Assertion;
    contain(value: string): Assertion;
  }
  export function expect(value: unknown): Assertion;
}
