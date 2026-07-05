const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

// Mainnet addresses hardcoded inside CreditSale. Mocks are installed at these
// addresses with hardhat_setCode so the contract runs unmodified.
const ADDR = {
  DUR: "0x92E1EbD0Cfac092047AB4a69B6E6a8ECA0687e26",
  USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  WBTC: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f",
  WETH: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
  WBTC_FEED: "0xd0C7101eACbB49F3deCcCc166d238410D6D46d57",
  ETH_FEED: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612",
  SEQ: "0xFdB631F5EE196F0ed6FAa767959853A9F217697D",
};

const WBTC_PRICE = 50000n * 10n ** 8n; // $50,000 (8 decimals)
const ETH_PRICE = 3000n * 10n ** 8n;

const DAY = 86400;
const DUR_1000 = ethers.parseUnits("1000", 18);
const PRICE_100 = ethers.parseUnits("100", 6);

// Status enum
const ST = { Approved: 4n, Removed: 5n, Paid: 6n, Defaulted: 7n, PaidAfterDefault: 8n };

async function installMockAt(name, target) {
  const F = await ethers.getContractFactory(name);
  const inst = await F.deploy();
  await inst.waitForDeployment();
  const code = await ethers.provider.getCode(await inst.getAddress());
  await network.provider.send("hardhat_setCode", [target, code]);
  return ethers.getContractAt(name, target);
}

async function fixture() {
  const [deployer, seller, buyer, other] = await ethers.getSigners();

  const dur = await installMockAt("MockERC20", ADDR.DUR);
  const usdc = await installMockAt("MockERC20", ADDR.USDC);
  const wbtc = await installMockAt("MockERC20", ADDR.WBTC);
  const weth = await installMockAt("MockERC20", ADDR.WETH);
  await dur.init("Durvodik", "DUR", 18);
  await usdc.init("USD Coin", "USDC", 6);
  await wbtc.init("Wrapped BTC", "WBTC", 8);
  await weth.init("Wrapped Ether", "WETH", 18);

  const wbtcFeed = await installMockAt("MockAggregator", ADDR.WBTC_FEED);
  const ethFeed = await installMockAt("MockAggregator", ADDR.ETH_FEED);
  const seqFeed = await installMockAt("MockAggregator", ADDR.SEQ);
  await wbtcFeed.setDecimals(8);
  await ethFeed.setDecimals(8);

  const now = await time.latest();
  await wbtcFeed.setRound(WBTC_PRICE, now, now);
  await ethFeed.setRound(ETH_PRICE, now, now);
  // Sequencer: up (answer 0), came up 2h ago (past the 1h grace period)
  await seqFeed.setRound(0, now - 2 * 3600, now);

  const CS = await ethers.getContractFactory("CreditSale");
  const cs = await CS.deploy();
  await cs.waitForDeployment();
  const csAddr = await cs.getAddress();

  await dur.mint(seller.address, ethers.parseUnits("1000000", 18));
  await usdc.mint(buyer.address, ethers.parseUnits("1000000", 6));
  await wbtc.mint(buyer.address, ethers.parseUnits("10", 8));

  return { cs, csAddr, dur, usdc, wbtc, weth, wbtcFeed, ethFeed, seqFeed, deployer, seller, buyer, other };
}

async function freshenFeeds(env) {
  const now = await time.latest();
  await env.wbtcFeed.setRound(WBTC_PRICE, now, now);
  await env.ethFeed.setRound(ETH_PRICE, now, now);
}

async function createdId(cs, txPromise) {
  const rc = await (await txPromise).wait();
  for (const log of rc.logs) {
    try {
      const ev = cs.interface.parseLog(log);
      if (ev && ev.name === "ListingCreated") return ev.args.listingId;
    } catch (_) {}
  }
  throw new Error("ListingCreated event not found");
}

// Seller posts a WBTC-collateral sell (1000 DUR for 100 USDC, 7 days, 10% buffer),
// buyer approves with WBTC. Returns the listing id.
async function createAndApprove(env) {
  const { cs, csAddr, dur, wbtc, seller, buyer } = env;
  await dur.connect(seller).approve(csAddr, DUR_1000);
  const id = await createdId(
    cs,
    cs.connect(seller).postListingCollateralSell(DUR_1000, PRICE_100, 7, 1, 1000, 0, 0)
  );
  await wbtc.connect(buyer).approve(csAddr, ethers.MaxUint256);
  await cs.connect(buyer).approveListing(id, 0, 0);
  return id;
}

// Full paid collateralized trade: leaves pairwiseBL[buyer][seller] = 100 DUR.
async function buildBL(env) {
  const id = await createAndApprove(env);
  await env.usdc.connect(env.buyer).approve(env.csAddr, ethers.MaxUint256);
  await env.cs.connect(env.buyer).makePayment(id);
  return id;
}

describe("CreditSale", function () {
  // ────────────────────────────────────────────────────────────────────
  describe("Collateralized flow", function () {
    it("create escrows DUR; approve delivers DUR to buyer and pulls collateral", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, dur, wbtc, seller, buyer } = env;

      await dur.connect(seller).approve(csAddr, DUR_1000);
      const id = await createdId(
        cs,
        cs.connect(seller).postListingCollateralSell(DUR_1000, PRICE_100, 7, 1, 1000, 0, 0)
      );
      expect(await dur.balanceOf(csAddr)).to.equal(DUR_1000);

      await wbtc.connect(buyer).approve(csAddr, ethers.MaxUint256);
      await expect(cs.connect(buyer).approveListing(id, 0, 0)).to.emit(cs, "ListingApproved");

      // DUR delivered to buyer at approval
      expect(await dur.balanceOf(buyer.address)).to.equal(DUR_1000);
      // Collateral: 100 USDC * 1.10 buffer at $50k => 0.0022 WBTC = 220000 sats
      expect(await wbtc.balanceOf(csAddr)).to.equal(220000n);
      const info = await cs.getListingById(id);
      expect(info.status).to.equal(ST.Approved);
      expect(info.collateralAmount).to.equal(220000n);
    });

    it("makePayment pays the seller, returns all collateral, credits BL = dur/10", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, usdc, wbtc, seller, buyer } = env;
      const id = await createAndApprove(env);

      const buyerWbtcBefore = await wbtc.balanceOf(buyer.address);
      await usdc.connect(buyer).approve(csAddr, ethers.MaxUint256);
      await expect(cs.connect(buyer).makePayment(id)).to.emit(cs, "PaymentCompleted");

      expect(await usdc.balanceOf(seller.address)).to.equal(PRICE_100);
      expect(await wbtc.balanceOf(buyer.address)).to.equal(buyerWbtcBefore + 220000n);
      expect((await cs.getListingById(id)).status).to.equal(ST.Paid);
      expect(await cs.pairwiseBL(buyer.address, seller.address)).to.equal(
        ethers.parseUnits("100", 18)
      );
    });

    it("late payment is still allowed while the listing is Approved", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, usdc, buyer } = env;
      const id = await createAndApprove(env);
      await time.increase(7 * DAY + 3600); // past due
      await usdc.connect(buyer).approve(csAddr, ethers.MaxUint256);
      await expect(cs.connect(buyer).makePayment(id)).to.emit(cs, "PaymentCompleted");
    });

    it("claimDefault (seller): debt-equivalent to seller, surplus back to buyer, BL zeroed", async function () {
      const env = await loadFixture(fixture);
      const { cs, wbtc, seller, buyer } = env;
      const id = await createAndApprove(env);

      const buyerWbtcAfterApprove = await wbtc.balanceOf(buyer.address);
      await time.increase(7 * DAY + 10);
      await freshenFeeds(env);

      await expect(cs.connect(seller).claimDefault(id))
        .to.emit(cs, "BuyerDefaulted")
        .and.to.emit(cs, "CollateralClaimed");

      // Debt-equivalent (buffer 0): 100 USDC at $50k = 200000 sats to seller
      expect(await wbtc.balanceOf(seller.address)).to.equal(200000n);
      // Surplus 20000 sats returned to buyer
      expect(await wbtc.balanceOf(buyer.address)).to.equal(buyerWbtcAfterApprove + 20000n);
      expect((await cs.getListingById(id)).status).to.equal(ST.Defaulted);
      expect(await cs.pairwiseBL(buyer.address, seller.address)).to.equal(0n);
    });

    it("claimDefault (buyer) produces the identical split", async function () {
      const env = await loadFixture(fixture);
      const { cs, wbtc, seller, buyer } = env;
      const id = await createAndApprove(env);

      const buyerWbtcAfterApprove = await wbtc.balanceOf(buyer.address);
      await time.increase(7 * DAY + 10);
      await freshenFeeds(env);

      await cs.connect(buyer).claimDefault(id);
      expect(await wbtc.balanceOf(seller.address)).to.equal(200000n);
      expect(await wbtc.balanceOf(buyer.address)).to.equal(buyerWbtcAfterApprove + 20000n);
    });

    it("makePayment reverts once the listing is Defaulted", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, usdc, seller, buyer } = env;
      const id = await createAndApprove(env);
      await time.increase(7 * DAY + 10);
      await freshenFeeds(env);
      await cs.connect(seller).claimDefault(id);

      await usdc.connect(buyer).approve(csAddr, ethers.MaxUint256);
      await expect(cs.connect(buyer).makePayment(id)).to.be.revertedWithCustomError(
        cs,
        "NotApproved"
      );
    });

    it("cancelListing returns the escrow; approving a cancelled listing reverts", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, dur, wbtc, seller, buyer } = env;
      const sellerDurBefore = await dur.balanceOf(seller.address);

      await dur.connect(seller).approve(csAddr, DUR_1000);
      const id = await createdId(
        cs,
        cs.connect(seller).postListingCollateralSell(DUR_1000, PRICE_100, 7, 1, 1000, 0, 0)
      );
      await cs.connect(seller).cancelListing(id);

      expect(await dur.balanceOf(seller.address)).to.equal(sellerDurBefore);
      expect((await cs.getListingById(id)).status).to.equal(ST.Removed);

      await wbtc.connect(buyer).approve(csAddr, ethers.MaxUint256);
      await expect(cs.connect(buyer).approveListing(id, 0, 0)).to.be.revertedWithCustomError(
        cs,
        "NotPending"
      );
    });
  });

  // ────────────────────────────────────────────────────────────────────
  describe("Oracle protections", function () {
    it("price deviation between creation snapshot and approval reverts", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, dur, wbtc, wbtcFeed, seller, buyer } = env;

      await dur.connect(seller).approve(csAddr, DUR_1000);
      const id = await createdId(
        cs,
        cs.connect(seller).postListingCollateralSell(DUR_1000, PRICE_100, 7, 1, 1000, 0, 0)
      );

      // Move price +4% (default tolerance is 2%)
      const now = await time.latest();
      await wbtcFeed.setRound(52000n * 10n ** 8n, now, now);

      await wbtc.connect(buyer).approve(csAddr, ethers.MaxUint256);
      await expect(cs.connect(buyer).approveListing(id, 0, 0)).to.be.revertedWithCustomError(
        cs,
        "CreatorDeviationExceeded"
      );
    });

    it("a stale Chainlink feed blocks listing creation", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, dur, wbtcFeed, seller } = env;
      const now = await time.latest();
      await wbtcFeed.setRound(WBTC_PRICE, now, now - 2 * 3600); // updated 2h ago (> 1h threshold)

      await dur.connect(seller).approve(csAddr, DUR_1000);
      await expect(
        cs.connect(seller).postListingCollateralSell(DUR_1000, PRICE_100, 7, 1, 1000, 0, 0)
      ).to.be.revertedWithCustomError(cs, "StaleChainlinkPrice");
    });

    it("sequencer down / in grace blocks price-dependent actions", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, dur, seqFeed, seller } = env;
      await dur.connect(seller).approve(csAddr, DUR_1000);

      let now = await time.latest();
      await seqFeed.setRound(1, now - 2 * 3600, now); // down
      await expect(
        cs.connect(seller).postListingCollateralSell(DUR_1000, PRICE_100, 7, 1, 1000, 0, 0)
      ).to.be.revertedWithCustomError(cs, "SequencerDown");

      now = await time.latest();
      await seqFeed.setRound(0, now - 60, now); // up, but only 60s ago (grace 1h)
      await expect(
        cs.connect(seller).postListingCollateralSell(DUR_1000, PRICE_100, 7, 1, 1000, 0, 0)
      ).to.be.revertedWithCustomError(cs, "SequencerGracePeriod");
    });
  });

  // ────────────────────────────────────────────────────────────────────
  describe("Sequencer liveness fallback on claims (dead uptime feed)", function () {
    it("dead feed: claim fails closed before dueDate+48h, then bypasses with event", async function () {
      const env = await loadFixture(fixture);
      const { cs, seqFeed, seller } = env;
      const id = await createAndApprove(env);

      // Kill the sequencer uptime feed the way Chainlink deprecations behave:
      // the proxy keeps its code but every latestRoundData() call reverts.
      // (A truly code-less address is not reachable for the hardcoded proxy
      // post-Cancun, since selfdestruct no longer removes code.)
      await seqFeed.setRevertMode(true);

      // dueDate + 1h: fail closed
      await time.increase(7 * DAY + 3600);
      await freshenFeeds(env);
      await expect(cs.connect(seller).claimDefault(id)).to.be.revertedWithCustomError(
        cs,
        "SequencerFeedDead"
      );

      // dueDate + 49h: liveness wins, gate bypassed, claim settles
      await time.increase(48 * 3600);
      await freshenFeeds(env);
      await expect(cs.connect(seller).claimDefault(id))
        .to.emit(cs, "ClaimSequencerGateBypassed")
        .withArgs(id);
      expect((await cs.getListingById(id)).status).to.equal(ST.Defaulted);
    });

    it("an answering 'down' feed is never bypassed, even after dueDate+48h", async function () {
      const env = await loadFixture(fixture);
      const { cs, seqFeed, seller } = env;
      const id = await createAndApprove(env);

      await time.increase(7 * DAY + 49 * 3600);
      await freshenFeeds(env);
      const now = await time.latest();
      await seqFeed.setRound(1, now - 2 * 3600, now); // sequencer reports DOWN

      await expect(cs.connect(seller).claimDefault(id)).to.be.revertedWithCustomError(
        cs,
        "SequencerDown"
      );
    });
  });

  // ────────────────────────────────────────────────────────────────────
  describe("Business Level (uncollateralized credit)", function () {
    it("uncollateralized approval is gated by 10x pairwise BL", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, dur, usdc, seller, buyer } = env;
      await buildBL(env); // pairwiseBL[buyer][seller] = 100 DUR

      // 11 DUR needs 110 BL > 100 -> revert
      await dur.connect(seller).approve(csAddr, ethers.parseUnits("11", 18));
      const idTooBig = await createdId(
        cs,
        cs.connect(seller).postListingNoCollateralSell(ethers.parseUnits("11", 18), PRICE_100, 7, 0)
      );
      await expect(cs.connect(buyer).approveListing(idTooBig, 0, 0)).to.be.revertedWithCustomError(
        cs,
        "BLExposureLimit"
      );

      // 10 DUR needs exactly 100 BL -> ok; payment then credits full 10 DUR
      await dur.connect(seller).approve(csAddr, ethers.parseUnits("10", 18));
      const idOk = await createdId(
        cs,
        cs.connect(seller).postListingNoCollateralSell(ethers.parseUnits("10", 18), PRICE_100, 7, 0)
      );
      await cs.connect(buyer).approveListing(idOk, 0, 0);
      await usdc.connect(buyer).approve(csAddr, ethers.MaxUint256);
      await cs.connect(buyer).makePayment(idOk);
      expect(await cs.pairwiseBL(buyer.address, seller.address)).to.equal(
        ethers.parseUnits("110", 18)
      );
    });

    it("uncollateralized default: seller-only claim, blacklist, then rehabilitation", async function () {
      const env = await loadFixture(fixture);
      const { cs, csAddr, dur, usdc, seller, buyer } = env;
      await buildBL(env);

      await dur.connect(seller).approve(csAddr, ethers.parseUnits("10", 18));
      const id = await createdId(
        cs,
        cs.connect(seller).postListingNoCollateralSell(ethers.parseUnits("10", 18), PRICE_100, 7, 0)
      );
      await cs.connect(buyer).approveListing(id, 0, 0);
      await time.increase(7 * DAY + 10);

      // Buyer cannot claim an uncollateralized default
      await expect(cs.connect(buyer).claimDefault(id)).to.be.revertedWithCustomError(
        cs,
        "OnlySeller"
      );

      await expect(cs.connect(seller).claimDefault(id)).to.emit(cs, "BuyerDefaulted");
      expect(await cs.blacklist(buyer.address)).to.equal(true);
      expect(await cs.pairwiseBL(buyer.address, seller.address)).to.equal(0n);

      // Blacklisted buyer cannot open new uncollateralized activity
      await expect(
        cs.connect(buyer).postListingNoCollateralBuy(ethers.parseUnits("1", 18), PRICE_100, 7, 0)
      ).to.be.revertedWithCustomError(cs, "Blacklisted");

      // Repayment rehabilitates (participation restored, trust not restored)
      await usdc.connect(buyer).approve(csAddr, ethers.MaxUint256);
      await expect(cs.connect(buyer).payAfterDefault(id)).to.emit(cs, "BuyerRehabilitated");
      expect(await cs.blacklist(buyer.address)).to.equal(false);
      expect((await cs.getListingById(id)).status).to.equal(ST.PaidAfterDefault);
      expect(await cs.pairwiseBL(buyer.address, seller.address)).to.equal(0n);
    });

    it("no-collateral buy offers reserve 10x BL against totalBL and release on cancel", async function () {
      const env = await loadFixture(fixture);
      const { cs, buyer } = env;
      await buildBL(env); // totalBL[buyer] = 100 DUR

      const id = await createdId(
        cs,
        cs.connect(buyer).postListingNoCollateralBuy(ethers.parseUnits("10", 18), PRICE_100, 7, 0)
      );
      expect(await cs.pendingBuyNoCollateralBL(buyer.address)).to.equal(
        ethers.parseUnits("100", 18)
      );

      // Reservation is full: even 1 more DUR exceeds totalBL
      await expect(
        cs.connect(buyer).postListingNoCollateralBuy(ethers.parseUnits("1", 18), PRICE_100, 7, 0)
      ).to.be.revertedWithCustomError(cs, "TotalBLLimit");

      await cs.connect(buyer).cancelListing(id);
      expect(await cs.pendingBuyNoCollateralBL(buyer.address)).to.equal(0n);
    });
  });
});
