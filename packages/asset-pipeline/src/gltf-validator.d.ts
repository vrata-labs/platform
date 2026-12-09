declare module "gltf-validator" {
  export function validateBytes(bytes: Uint8Array, options: {
    format: "glb" | "gltf";
    externalResourceFunction?: (uri: string) => Promise<Uint8Array>;
  }): Promise<{
    issues: {
      numErrors: number;
      messages: Array<{ severity: number; code: string; pointer?: string }>;
    };
  }>;
}
