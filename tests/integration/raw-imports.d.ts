// Vite returns a file's text for `?raw` imports. The OpenAPI drift test reads the spec and router source this way.
declare module '*?raw' {
  const content: string;
  export default content;
}
