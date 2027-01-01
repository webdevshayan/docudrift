import { Command } from "commander";

const program = new Command();
program
  .option("--port <n>", "port to listen on")
  .option("--verbose", "verbose output")
  .command("scan")
  .command("sync");
