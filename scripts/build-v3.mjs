// Compiles the version 3 market contracts with the pinned compiler settings
// and writes one JSON artifact per contract to build/v3.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import solc from "solc";
import { keccak256 } from "ethers";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = path.join(root, "contracts/v3");
export const SOLC_VERSION = "0.8.39+commit.ce47f2c8.Emscripten.clang";
export const SETTINGS = { optimizer: { enabled: true, runs: 500 }, viaIR: true, evmVersion: "london" };

export function compileV3() {
  if (solc.version() !== SOLC_VERSION) throw new Error(`Expected solc ${SOLC_VERSION}, found ${solc.version()}`);
  const sources = {};
  for (const file of readdirSync(sourceDir).filter((name) => name.endsWith(".sol")).sort()) {
    sources[`contracts/v3/${file}`] = { content: readFileSync(path.join(sourceDir, file), "utf8") };
  }
  const input = {
    language: "Solidity",
    sources,
    settings: {
      ...SETTINGS,
      metadata: { bytecodeHash: "none", appendCBOR: false },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors || []).filter((entry) => entry.severity === "error");
  for (const entry of output.errors || []) if (entry.severity !== "error") console.warn(entry.formattedMessage);
  if (errors.length) throw new Error(errors.map((entry) => entry.formattedMessage).join("\n"));
  const contracts = {};
  for (const [file, entries] of Object.entries(output.contracts)) {
    for (const [name, value] of Object.entries(entries)) {
      if (!value.evm.bytecode.object) continue;
      const bytecode = `0x${value.evm.bytecode.object}`;
      contracts[name] = {
        contract: name,
        source: file,
        solcVersion: SOLC_VERSION,
        settings: SETTINGS,
        abi: value.abi,
        bytecode,
        bytecodeHash: keccak256(bytecode),
        deployedSize: value.evm.deployedBytecode.object.length / 2,
      };
    }
  }
  return contracts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const contracts = compileV3();
  const outDir = path.join(root, "build/v3");
  mkdirSync(outDir, { recursive: true });
  for (const artifact of Object.values(contracts)) {
    writeFileSync(path.join(outDir, `${artifact.contract}.json`), `${JSON.stringify(artifact, null, 2)}\n`);
    console.log(`${artifact.contract.padEnd(36)} ${String(artifact.deployedSize).padStart(6)} bytes  ${artifact.bytecodeHash}`);
  }
}
