declare module "*.sql" {
  const text: string;
  export default text;
}

// Shell completion scripts (src/cli/completions), imported as text.
declare module "*.sh" {
  const text: string;
  export default text;
}
declare module "*.bash" {
  const text: string;
  export default text;
}
declare module "*.zsh" {
  const text: string;
  export default text;
}
declare module "*.fish" {
  const text: string;
  export default text;
}
