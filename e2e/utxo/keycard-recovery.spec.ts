import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { BIP32, Transaction, fixedScriptWallet } from '@bitgo/wasm-utxo';
import {
  decryptKeycardBoxValue,
  getKeycardBoxValue,
  hasKeycardPdfFixture,
  loadKeycardEntriesFromEnv,
} from '../keycard';
import {
  launchApp,
  pauseForVideo,
  redactSensitiveFieldsForVideo,
} from './helpers';

const RECOVERY_DESTINATION = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const INPUT_VALUE = BigInt(100_000);
const OUTPUT_VALUE = BigInt(90_000);
const { ChainCode } = fixedScriptWallet;

function createUnsignedPsbt(
  userXprv: string,
  backupXprv: string,
  bitgoXpub: string
): string {
  const userKey = BIP32.fromBase58(userXprv);
  const backupKey = BIP32.fromBase58(backupXprv);
  const bitgoKey = BIP32.fromBase58(bitgoXpub);
  const walletKeys = fixedScriptWallet.RootWalletKeys.from({
    triple: [userKey, backupKey, bitgoKey],
    derivationPrefixes: ['m/0/0', 'm/0/0', 'm/0/0'],
  });
  const psbt = fixedScriptWallet.BitGoPsbt.createEmpty('tbtc', walletKeys, {
    version: 2,
    lockTime: 0,
  });

  psbt.addWalletInput(
    { txid: 'ab'.repeat(32), vout: 0, value: INPUT_VALUE },
    walletKeys,
    {
      scriptId: { chain: ChainCode.value('p2wsh', 'external'), index: 0 },
      signPath: { signer: 'user', cosigner: 'bitgo' },
    }
  );
  psbt.addOutput(RECOVERY_DESTINATION, OUTPUT_VALUE);

  return Buffer.from(psbt.serialize()).toString('base64');
}

function stubTestHandlers(app: ElectronApplication) {
  return app.evaluate(({ ipcMain }) => {
    for (const channel of [
      'setBitGoEnvironment',
      'showSaveDialog',
      'writeFile',
      'broadcastTransaction',
    ]) {
      ipcMain.removeHandler(channel);
    }

    ipcMain.handle('setBitGoEnvironment', () => undefined);
    ipcMain.handle('showSaveDialog', () => ({
      filePath: '/tmp/test-keycard-recovery.json',
      canceled: false,
    }));
    ipcMain.handle('writeFile', () => undefined);
    ipcMain.handle('broadcastTransaction', () => {
      throw new Error('Broadcast must not be called by this test');
    });
  });
}

test.use({ screenshot: 'off', trace: 'off', video: 'off' });

test.describe('UTXO recovery from a CI keycard PDF', () => {
  test.skip(
    !hasKeycardPdfFixture(),
    'Recovery keycard fixture is available only in CI'
  );

  let app: ElectronApplication;
  let page: Page;

  test.beforeEach(async () => {
    ({ app, page } = await launchApp());
    await redactSensitiveFieldsForVideo(page);
  });

  test.afterEach(async () => {
    if (process.env.RECOVERY_KEEP_OPEN === '1') {
      console.log(
        'Recovery app is kept open; close the Electron window to finish the test.'
      );
      await new Promise<void>(resolve => app.once('close', () => resolve()));
      return;
    }
    await app.close();
  });

  test('parses a keycard and generates a fully signed transaction from a PSBT', async () => {
    if (process.env.RECOVERY_KEEP_OPEN === '1') {
      test.setTimeout(0);
    }

    const walletPassphrase = process.env.RECOVERY_WALLET_PASSPHRASE;
    if (!walletPassphrase) {
      throw new Error('Set RECOVERY_WALLET_PASSPHRASE for this test');
    }

    const entries = await loadKeycardEntriesFromEnv();
    const userKey = getKeycardBoxValue(entries, 'A');
    const backupKey = getKeycardBoxValue(entries, 'B');
    const bitgoKey = getKeycardBoxValue(entries, 'C');
    const [userXprv, backupXprv] = await Promise.all([
      decryptKeycardBoxValue(userKey, walletPassphrase),
      decryptKeycardBoxValue(backupKey, walletPassphrase),
    ]);
    const psbt = createUnsignedPsbt(userXprv, backupXprv, bitgoKey);
    await stubTestHandlers(app);

    await page.evaluate(() => {
      window.location.hash = '/test/non-bitgo-recovery/tbtc';
    });
    await pauseForVideo(page);
    await page.waitForSelector('[name="recoverySource"]');
    await pauseForVideo(page);

    await page.selectOption('[name="recoverySource"]', 'psbt');
    await pauseForVideo(page);
    await page.waitForSelector('[name="psbt"]');
    await pauseForVideo(page);
    await page.fill('[name="userKey"]', userKey);
    await pauseForVideo(page);
    await page.fill('[name="backupKey"]', backupKey);
    await pauseForVideo(page);
    await page.fill('[name="bitgoKey"]', bitgoKey);
    await pauseForVideo(page);
    await page.fill('[name="walletPassphrase"]', walletPassphrase);
    await pauseForVideo(page);
    await page.fill('[name="psbt"]', psbt);
    await pauseForVideo(page);

    await page.click('button[type="submit"]');
    await pauseForVideo(page);

    await page.waitForURL(/non-bitgo-recovery\/tbtc\/success/, {
      timeout: 10_000,
    });
    await pauseForVideo(page);
    await expect(page.getByText('We recommend')).toBeVisible();

    const generatedTransactionHex = await page
      .getByLabel('Transaction Hex')
      .inputValue();
    expect(generatedTransactionHex).toMatch(/^[0-9a-f]+$/i);
    expect(generatedTransactionHex.length).toBeGreaterThan(0);

    const generatedTransaction = Transaction.fromBytes(
      Buffer.from(generatedTransactionHex, 'hex'),
      'tbtc'
    );
    expect(generatedTransaction.getInputs()).toHaveLength(1);
    expect(generatedTransaction.getOutputs()).toHaveLength(1);

    const witness = generatedTransaction.getInputs()[0]?.witness ?? [];
    expect(witness).toHaveLength(4);
    const witnessScript = witness[witness.length - 1];
    if (!witnessScript || witnessScript.length === 0) {
      throw new Error('Generated transaction is missing its witness script');
    }
    expect(witness.slice(0, -1).filter(item => item.length > 0)).toHaveLength(
      2
    );
  });
});
