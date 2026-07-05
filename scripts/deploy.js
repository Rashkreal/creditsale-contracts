const hre = require("hardhat");

async function main() {
  const CreditSale = await hre.ethers.getContractFactory("CreditSale");
  const creditSale = await CreditSale.deploy();
  await creditSale.waitForDeployment();
  console.log("CreditSale deployed to:", await creditSale.getAddress());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});