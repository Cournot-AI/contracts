import { expect } from "chai";
import { network } from "hardhat";

const { ethers } = await network.create();

const EVENT = ethers.id("event-1");
const HASH_A = ethers.id("proof-a");
const HASH_B = ethers.id("proof-b");

describe("OracleProof", () => {
  async function deploy() {
    const [owner, submitter, disputer, stranger] = await ethers.getSigners();
    const impl = await ethers.deployContract("OracleProof");
    const initData = impl.interface.encodeFunctionData("initialize", [owner.address]);
    const proxy = await ethers.deployContract("ERC1967Proxy", [impl.target, initData]);
    const oracle = await ethers.getContractAt("OracleProof", proxy.target);
    return { oracle, impl, owner, submitter, disputer, stranger };
  }

  describe("initialization", () => {
    it("sets the owner and starts closed", async () => {
      const { oracle, owner } = await deploy();
      expect(await oracle.owner()).to.equal(owner.address);
      expect(await oracle.openSubmit()).to.equal(false);
      expect(await oracle.openDispute()).to.equal(false);
    });

    it("cannot be initialized twice", async () => {
      const { oracle, stranger } = await deploy();
      await expect(oracle.initialize(stranger.address)).to.be.revertedWithCustomError(
        oracle,
        "InvalidInitialization",
      );
    });

    it("locks the implementation contract", async () => {
      const { impl, stranger } = await deploy();
      await expect(impl.initialize(stranger.address)).to.be.revertedWithCustomError(
        impl,
        "InvalidInitialization",
      );
    });
  });

  describe("admin", () => {
    it("lets only the owner change roles and open flags", async () => {
      const { oracle, stranger } = await deploy();
      const asStranger = oracle.connect(stranger);
      for (const call of [
        asStranger.setSubmitter(stranger.address, true),
        asStranger.setDisputer(stranger.address, true),
        asStranger.setOpenSubmit(true),
        asStranger.setOpenDispute(true),
      ]) {
        await expect(call)
          .to.be.revertedWithCustomError(oracle, "OwnableUnauthorizedAccount")
          .withArgs(stranger.address);
      }
    });

    it("grants and revokes roles", async () => {
      const { oracle, submitter, disputer } = await deploy();
      await oracle.setSubmitter(submitter.address, true);
      await oracle.setDisputer(disputer.address, true);
      expect(await oracle.submitters(submitter.address)).to.equal(true);
      expect(await oracle.disputers(disputer.address)).to.equal(true);

      await oracle.setSubmitter(submitter.address, false);
      await oracle.setDisputer(disputer.address, false);
      expect(await oracle.submitters(submitter.address)).to.equal(false);
      expect(await oracle.disputers(disputer.address)).to.equal(false);
    });

    it("lets only the owner upgrade", async () => {
      const { oracle, stranger } = await deploy();
      const next = await ethers.deployContract("OracleProof");
      await expect(oracle.connect(stranger).upgradeToAndCall(next.target, "0x"))
        .to.be.revertedWithCustomError(oracle, "OwnableUnauthorizedAccount")
        .withArgs(stranger.address);

      await oracle.upgradeToAndCall(next.target, "0x");
      const slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
      const stored = await ethers.provider.getStorage(oracle.target, slot);
      expect(ethers.getAddress(ethers.dataSlice(stored, 12))).to.equal(next.target);
    });
  });

  describe("submitProof", () => {
    it("stores proofs and emits ProofSubmitted", async () => {
      const { oracle, submitter } = await deploy();
      await oracle.setSubmitter(submitter.address, true);

      await expect(oracle.connect(submitter).submitProof(EVENT, ["a", "b"], [HASH_A, HASH_B]))
        .to.emit(oracle, "ProofSubmitted")
        .withArgs(EVENT, ["a", "b"], [HASH_A, HASH_B]);

      expect(await oracle.proofs(EVENT, "a")).to.equal(HASH_A);
      expect(await oracle.proofs(EVENT, "b")).to.equal(HASH_B);
    });

    it("rejects callers without the submitter role, including the owner", async () => {
      const { oracle, owner, stranger } = await deploy();
      for (const signer of [owner, stranger]) {
        await expect(
          oracle.connect(signer).submitProof(EVENT, ["a"], [HASH_A]),
        ).to.be.revertedWithCustomError(oracle, "Unauthorized");
      }
    });

    it("rejects a revoked submitter", async () => {
      const { oracle, submitter } = await deploy();
      await oracle.setSubmitter(submitter.address, true);
      await oracle.setSubmitter(submitter.address, false);
      await expect(
        oracle.connect(submitter).submitProof(EVENT, ["a"], [HASH_A]),
      ).to.be.revertedWithCustomError(oracle, "Unauthorized");
    });

    it("accepts anyone while openSubmit is on", async () => {
      const { oracle, stranger } = await deploy();
      await oracle.setOpenSubmit(true);
      await oracle.connect(stranger).submitProof(EVENT, ["a"], [HASH_A]);
      expect(await oracle.proofs(EVENT, "a")).to.equal(HASH_A);

      await oracle.setOpenSubmit(false);
      await expect(
        oracle.connect(stranger).submitProof(EVENT, ["b"], [HASH_B]),
      ).to.be.revertedWithCustomError(oracle, "Unauthorized");
    });

    it("rejects empty and mismatched input", async () => {
      const { oracle } = await deploy();
      await oracle.setOpenSubmit(true);
      await expect(oracle.submitProof(EVENT, [], [])).to.be.revertedWith("invalid input");
      await expect(oracle.submitProof(EVENT, ["a", "b"], [HASH_A])).to.be.revertedWith("invalid input");
    });

    it("never overwrites an existing proof", async () => {
      const { oracle } = await deploy();
      await oracle.setOpenSubmit(true);
      await oracle.submitProof(EVENT, ["a"], [HASH_A]);

      await expect(oracle.submitProof(EVENT, ["b", "a"], [HASH_B, HASH_B]))
        .to.be.revertedWithCustomError(oracle, "AlreadySubmitted")
        .withArgs(EVENT, "a");

      // the whole batch rolled back, and the original proof is intact
      expect(await oracle.proofs(EVENT, "b")).to.equal(ethers.ZeroHash);
      expect(await oracle.proofs(EVENT, "a")).to.equal(HASH_A);
    });

    it("rejects a duplicate name inside one batch", async () => {
      const { oracle } = await deploy();
      await oracle.setOpenSubmit(true);
      await expect(oracle.submitProof(EVENT, ["a", "a"], [HASH_A, HASH_B]))
        .to.be.revertedWithCustomError(oracle, "AlreadySubmitted")
        .withArgs(EVENT, "a");
    });

    it("keeps the same name separate across events", async () => {
      const { oracle } = await deploy();
      const other = ethers.id("event-2");
      await oracle.setOpenSubmit(true);
      await oracle.submitProof(EVENT, ["a"], [HASH_A]);
      await oracle.submitProof(other, ["a"], [HASH_B]);
      expect(await oracle.proofs(EVENT, "a")).to.equal(HASH_A);
      expect(await oracle.proofs(other, "a")).to.equal(HASH_B);
    });
  });

  describe("disputeProof", () => {
    async function deployWithProof() {
      const ctx = await deploy();
      await ctx.oracle.setSubmitter(ctx.submitter.address, true);
      await ctx.oracle.setDisputer(ctx.disputer.address, true);
      await ctx.oracle.connect(ctx.submitter).submitProof(EVENT, ["a"], [HASH_A]);
      return ctx;
    }

    it("marks the proof disputed and emits ProofDisputed", async () => {
      const { oracle, disputer } = await deployWithProof();
      await expect(oracle.connect(disputer).disputeProof(EVENT, "a"))
        .to.emit(oracle, "ProofDisputed")
        .withArgs(EVENT, "a");
      expect(await oracle.disputed(EVENT, "a")).to.equal(true);
      expect(await oracle.proofs(EVENT, "a")).to.equal(HASH_A);
    });

    it("rejects callers without the disputer role, including submitters", async () => {
      const { oracle, owner, submitter, stranger } = await deployWithProof();
      for (const signer of [owner, submitter, stranger]) {
        await expect(oracle.connect(signer).disputeProof(EVENT, "a")).to.be.revertedWithCustomError(
          oracle,
          "Unauthorized",
        );
      }
    });

    it("accepts anyone while openDispute is on", async () => {
      const { oracle, stranger } = await deployWithProof();
      await oracle.setOpenDispute(true);
      await oracle.connect(stranger).disputeProof(EVENT, "a");
      expect(await oracle.disputed(EVENT, "a")).to.equal(true);
    });

    it("rejects a proof that does not exist", async () => {
      const { oracle, disputer } = await deployWithProof();
      await expect(oracle.connect(disputer).disputeProof(EVENT, "missing"))
        .to.be.revertedWithCustomError(oracle, "ProofNotFound")
        .withArgs(EVENT, "missing");
    });

    it("rejects a second dispute", async () => {
      const { oracle, disputer } = await deployWithProof();
      await oracle.connect(disputer).disputeProof(EVENT, "a");
      await expect(oracle.connect(disputer).disputeProof(EVENT, "a"))
        .to.be.revertedWithCustomError(oracle, "AlreadyDisputed")
        .withArgs(EVENT, "a");
    });
  });
});
