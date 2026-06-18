const fs = require("fs");
const path = require("path");

function loadSolc() {
  try {
    return require("solc");
  } catch (error) {
    const fallback = path.resolve(__dirname, "../../ritual-jigsaw/node_modules/solc");
    if (fs.existsSync(path.join(fallback, "package.json"))) {
      return require(fallback);
    }

    throw error;
  }
}

const solc = loadSolc();

const root = path.resolve(__dirname, "..");
const contractPath = path.join(root, "contracts", "RitualAuditConsumer.sol");
const source = fs.readFileSync(contractPath, "utf8");

const input = {
  language: "Solidity",
  sources: {
    "RitualAuditConsumer.sol": {
      content: source
    }
  },
  settings: {
    viaIR: true,
    optimizer: {
      enabled: true,
      runs: 200
    },
    outputSelection: {
      "*": {
        "*": ["abi", "evm.bytecode.object"]
      }
    }
  }
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));
const errors = output.errors || [];
const fatal = errors.filter((error) => error.severity === "error");

for (const error of errors) {
  console.error(error.formattedMessage);
}

if (fatal.length) {
  process.exit(1);
}

const compiled = output.contracts["RitualAuditConsumer.sol"].RitualAuditConsumer;
const artifactDir = path.join(root, "artifacts");
fs.mkdirSync(artifactDir, { recursive: true });
fs.writeFileSync(
  path.join(artifactDir, "RitualAuditConsumer.json"),
  JSON.stringify(
    {
      contractName: "RitualAuditConsumer",
      abi: compiled.abi,
      bytecode: `0x${compiled.evm.bytecode.object}`
    },
    null,
    2
  )
);

console.log("Compiled RitualAuditConsumer");
