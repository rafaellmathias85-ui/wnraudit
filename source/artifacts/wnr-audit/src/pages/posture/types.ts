export interface PostureControl {
  key: string;
  title: string;
  status: "conforme" | "nao_conforme" | "nao_aplicavel" | "erro";
  current: string;
  expected: string;
  canRemediate: boolean;
}
