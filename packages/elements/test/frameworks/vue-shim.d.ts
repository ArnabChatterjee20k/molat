// For tsc, which can't read .vue files; vue-tsc checks the fixture itself (npm run typecheck).
declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<{}, {}, any>;
  export default component;
}
