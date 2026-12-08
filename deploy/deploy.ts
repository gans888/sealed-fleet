import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const deployedSealedFleet = await deploy("SealedFleet", {
    from: deployer,
    log: true,
  });

  console.log(`SealedFleet contract: `, deployedSealedFleet.address);
};
export default func;
func.id = "deploy_sealedFleet"; // id required to prevent reexecution
func.tags = ["SealedFleet"];
