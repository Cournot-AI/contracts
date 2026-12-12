import { expect } from "chai";
import { network } from "hardhat";
import { NAME, SYMBOL, TOTAL_SUPPLY } from "../scripts/oft/config.js";

const { ethers } = await network.create();

const EID_HOME = 1;
const EID_REMOTE = 2;
const FEE = ethers.parseEther("0.001");

const toBytes32 = (address: string) => ethers.zeroPadValue(address, 32);

describe("CournotToken", () => {
  async function deploy() {
    const [deployer, alice, bob] = await ethers.getSigners();

    const endpointHome = await ethers.deployContract("EndpointMock", [EID_HOME]);
    const endpointRemote = await ethers.deployContract("EndpointMock", [EID_REMOTE]);
    await endpointHome.setRemote(endpointRemote.target);
    await endpointRemote.setRemote(endpointHome.target);
    await endpointHome.setNativeFee(FEE);
    await endpointRemote.setNativeFee(FEE);

    const home = await ethers.deployContract("CournotToken", [NAME, SYMBOL, endpointHome.target, TOTAL_SUPPLY]);
    const remote = await ethers.deployContract("CournotToken", [NAME, SYMBOL, endpointRemote.target, 0n]);

    return { deployer, alice, bob, endpointHome, endpointRemote, home, remote };
  }

  async function deployWired() {
    const ctx = await deploy();
    await ctx.home.setPeer(EID_REMOTE, toBytes32(ctx.remote.target as string));
    await ctx.remote.setPeer(EID_HOME, toBytes32(ctx.home.target as string));
    return ctx;
  }

  function sendParam(dstEid: number, to: string, amount: bigint, minAmount = amount) {
    return {
      dstEid,
      to: toBytes32(to),
      amountLD: amount,
      minAmountLD: minAmount,
      extraOptions: "0x",
      composeMsg: "0x",
      oftCmd: "0x",
    };
  }

  describe("deployment", () => {
    it("has the configured name, symbol and decimals", async () => {
      const { home } = await deploy();
      expect(await home.name()).to.equal("Cournot");
      expect(await home.symbol()).to.equal("COURT");
      expect(await home.decimals()).to.equal(18n);
      expect(await home.sharedDecimals()).to.equal(6n);
    });

    it("mints exactly 1,000,000,000 COURT to the deployer on the home chain", async () => {
      const { home, deployer } = await deploy();
      expect(TOTAL_SUPPLY).to.equal(ethers.parseEther("1000000000"));
      expect(await home.totalSupply()).to.equal(TOTAL_SUPPLY);
      expect(await home.balanceOf(deployer.address)).to.equal(TOTAL_SUPPLY);
    });

    it("mints nothing on a remote chain", async () => {
      const { remote } = await deploy();
      expect(await remote.totalSupply()).to.equal(0n);
    });

    it("makes the deployer owner and LayerZero delegate", async () => {
      const { home, endpointHome, deployer } = await deploy();
      expect(await home.owner()).to.equal(deployer.address);
      expect(await home.endpoint()).to.equal(endpointHome.target);
      expect(await endpointHome.delegates(home.target)).to.equal(deployer.address);
    });

    it("has no way to mint after deployment", async () => {
      const { home } = await deploy();
      expect(home.interface.fragments.some((f) => "name" in f && /mint/i.test(String(f.name)))).to.equal(false);
    });
  });

  describe("ERC20", () => {
    it("transfers between accounts", async () => {
      const { home, deployer, alice } = await deploy();
      const amount = ethers.parseEther("100");
      await expect(home.transfer(alice.address, amount))
        .to.emit(home, "Transfer")
        .withArgs(deployer.address, alice.address, amount);
      expect(await home.balanceOf(alice.address)).to.equal(amount);
      expect(await home.balanceOf(deployer.address)).to.equal(TOTAL_SUPPLY - amount);
    });

    it("rejects a transfer above the balance", async () => {
      const { home, alice, bob } = await deploy();
      await expect(home.connect(alice).transfer(bob.address, 1n)).to.be.revertedWithCustomError(
        home,
        "ERC20InsufficientBalance",
      );
    });

    it("supports approve and transferFrom", async () => {
      const { home, deployer, alice, bob } = await deploy();
      const amount = ethers.parseEther("5");
      await home.approve(alice.address, amount);
      await home.connect(alice).transferFrom(deployer.address, bob.address, amount);
      expect(await home.balanceOf(bob.address)).to.equal(amount);
      expect(await home.allowance(deployer.address, alice.address)).to.equal(0n);

      await expect(
        home.connect(alice).transferFrom(deployer.address, bob.address, 1n),
      ).to.be.revertedWithCustomError(home, "ERC20InsufficientAllowance");
    });
  });

  describe("owner-only configuration", () => {
    it("rejects configuration from anyone else", async () => {
      const { home, remote, alice } = await deploy();
      const asAlice = home.connect(alice);
      for (const call of [
        asAlice.setPeer(EID_REMOTE, toBytes32(remote.target as string)),
        asAlice.setDelegate(alice.address),
        asAlice.setEnforcedOptions([]),
        asAlice.transferOwnership(alice.address),
      ]) {
        await expect(call)
          .to.be.revertedWithCustomError(home, "OwnableUnauthorizedAccount")
          .withArgs(alice.address);
      }
    });

    it("sets a peer", async () => {
      const { home, remote } = await deploy();
      const peer = toBytes32(remote.target as string);
      await expect(home.setPeer(EID_REMOTE, peer)).to.emit(home, "PeerSet").withArgs(EID_REMOTE, peer);
      expect(await home.peers(EID_REMOTE)).to.equal(peer);
    });

    it("hands owner and delegate over", async () => {
      const { home, endpointHome, deployer, alice } = await deploy();
      await home.setDelegate(alice.address);
      await home.transferOwnership(alice.address);

      expect(await endpointHome.delegates(home.target)).to.equal(alice.address);
      expect(await home.owner()).to.equal(alice.address);
      await expect(home.setDelegate(deployer.address))
        .to.be.revertedWithCustomError(home, "OwnableUnauthorizedAccount")
        .withArgs(deployer.address);
    });
  });

  describe("cross-chain send", () => {
    it("burns on the source chain and mints on the destination", async () => {
      const { home, remote, deployer, alice } = await deployWired();
      const amount = ethers.parseEther("1000");
      const param = sendParam(EID_REMOTE, alice.address, amount);

      const fee = await home.quoteSend(param, false);
      expect(fee.nativeFee).to.equal(FEE);

      await home.send(param, { nativeFee: fee.nativeFee, lzTokenFee: 0n }, deployer.address, {
        value: fee.nativeFee,
      });

      expect(await home.balanceOf(deployer.address)).to.equal(TOTAL_SUPPLY - amount);
      expect(await home.totalSupply()).to.equal(TOTAL_SUPPLY - amount);
      expect(await remote.balanceOf(alice.address)).to.equal(amount);
      expect(await remote.totalSupply()).to.equal(amount);
    });

    it("keeps the combined supply constant over a round trip", async () => {
      const { home, remote, deployer, alice } = await deployWired();
      const amount = ethers.parseEther("250");
      const fee = { nativeFee: FEE, lzTokenFee: 0n };

      await home.send(sendParam(EID_REMOTE, alice.address, amount), fee, deployer.address, { value: FEE });
      await remote
        .connect(alice)
        .send(sendParam(EID_HOME, alice.address, amount), fee, alice.address, { value: FEE });

      expect(await remote.totalSupply()).to.equal(0n);
      expect(await home.totalSupply()).to.equal(TOTAL_SUPPLY);
      expect(await home.balanceOf(alice.address)).to.equal(amount);
    });

    it("leaves dust below the shared decimals with the sender", async () => {
      const { home, remote, deployer, alice } = await deployWired();
      const sendable = ethers.parseEther("1");
      const dust = 123n; // below 1e12, the 18 -> 6 decimal conversion rate
      const param = sendParam(EID_REMOTE, alice.address, sendable + dust, sendable);

      await home.send(param, { nativeFee: FEE, lzTokenFee: 0n }, deployer.address, { value: FEE });

      expect(await home.balanceOf(deployer.address)).to.equal(TOTAL_SUPPLY - sendable);
      expect(await remote.balanceOf(alice.address)).to.equal(sendable);
    });

    it("reverts when the dust-free amount is below minAmountLD", async () => {
      const { home, deployer, alice } = await deployWired();
      const amount = ethers.parseEther("1") + 123n;
      await expect(
        home.send(sendParam(EID_REMOTE, alice.address, amount), { nativeFee: FEE, lzTokenFee: 0n }, deployer.address, {
          value: FEE,
        }),
      )
        .to.be.revertedWithCustomError(home, "SlippageExceeded")
        .withArgs(ethers.parseEther("1"), amount);
    });

    it("reverts when the destination has no peer", async () => {
      const { home, deployer, alice } = await deploy();
      await expect(
        home.send(sendParam(EID_REMOTE, alice.address, 10n ** 18n), { nativeFee: FEE, lzTokenFee: 0n }, deployer.address, {
          value: FEE,
        }),
      )
        .to.be.revertedWithCustomError(home, "NoPeer")
        .withArgs(EID_REMOTE);
    });

    it("reverts when the native fee is not paid exactly", async () => {
      const { home, deployer, alice } = await deployWired();
      await expect(
        home.send(sendParam(EID_REMOTE, alice.address, 10n ** 18n), { nativeFee: FEE, lzTokenFee: 0n }, deployer.address, {
          value: FEE - 1n,
        }),
      )
        .to.be.revertedWithCustomError(home, "NotEnoughNative")
        .withArgs(FEE - 1n);
    });

    it("reverts when the sender lacks the balance", async () => {
      const { home, alice } = await deployWired();
      await expect(
        home
          .connect(alice)
          .send(sendParam(EID_REMOTE, alice.address, 10n ** 18n), { nativeFee: FEE, lzTokenFee: 0n }, alice.address, {
            value: FEE,
          }),
      ).to.be.revertedWithCustomError(home, "ERC20InsufficientBalance");
    });

    it("applies enforced options to the outgoing message", async () => {
      const { home, endpointHome, deployer, alice } = await deployWired();
      // type 3 options: executor lzReceive with 80,000 gas
      const options = ethers.solidityPacked(
        ["uint16", "uint8", "uint16", "uint8", "uint128"],
        [3, 1, 17, 1, 80_000],
      );
      await home.setEnforcedOptions([{ eid: EID_REMOTE, msgType: 1, options }]);

      await home.send(sendParam(EID_REMOTE, alice.address, 10n ** 18n), { nativeFee: FEE, lzTokenFee: 0n }, deployer.address, {
        value: FEE,
      });
      expect(await endpointHome.lastOptions()).to.equal(options);
    });
  });

  describe("cross-chain receive", () => {
    // OFT message: bytes32 recipient ++ uint64 amount in shared (6) decimals
    const message = (to: string, amountSD: bigint) =>
      ethers.solidityPacked(["bytes32", "uint64"], [toBytes32(to), amountSD]);

    it("rejects lzReceive from anything but the endpoint", async () => {
      const { home, remote, alice } = await deployWired();
      const origin = { srcEid: EID_HOME, sender: toBytes32(home.target as string), nonce: 1n };
      await expect(
        remote.connect(alice).lzReceive(origin, ethers.ZeroHash, message(alice.address, 1_000_000n), alice.address, "0x"),
      )
        .to.be.revertedWithCustomError(remote, "OnlyEndpoint")
        .withArgs(alice.address);
      expect(await remote.totalSupply()).to.equal(0n);
    });

    it("rejects a message whose sender is not the configured peer", async () => {
      const { remote, endpointRemote, alice } = await deployWired();
      const forged = toBytes32(alice.address);
      const origin = { srcEid: EID_HOME, sender: forged, nonce: 1n };
      await expect(
        endpointRemote
          .connect(alice)
          .deliver(origin, toBytes32(remote.target as string), ethers.ZeroHash, message(alice.address, 1_000_000n)),
      )
        .to.be.revertedWithCustomError(remote, "OnlyPeer")
        .withArgs(EID_HOME, forged);
      expect(await remote.totalSupply()).to.equal(0n);
    });

    it("rejects a message from a chain with no peer", async () => {
      const { home, remote, endpointRemote, alice } = await deployWired();
      const origin = { srcEid: 999, sender: toBytes32(home.target as string), nonce: 1n };
      await expect(
        endpointRemote.deliver(
          origin,
          toBytes32(remote.target as string),
          ethers.ZeroHash,
          message(alice.address, 1_000_000n),
        ),
      )
        .to.be.revertedWithCustomError(remote, "NoPeer")
        .withArgs(999);
    });
  });
});
