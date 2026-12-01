declare module 'bencode' {
  export function encode(data: unknown): Buffer;
  export function decode(data: Buffer | string): unknown;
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
