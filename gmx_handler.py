import asyncio
import json
import sqlite3
import os
import socket
from pathlib import Path
from typing import List, Optional
from playwright.async_api import async_playwright, Page, BrowserContext
from hcaptcha_challenger.agent import AgentV, AgentConfig
from hcaptcha_challenger.models import CaptchaResponse
import logging

# Setup logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')
logger = logging.getLogger(__name__)

class Config:
    """Configuration class to hold environment variables and settings"""
    def __init__(self):
        self.chrome_port = 9222
        self.cdp_endpoint = f"http://127.0.0.1:{self.chrome_port}"
        self.gemini_api_key = os.getenv('GEMINI_API_KEY')
        self.accounts_file = 'accounts.json'
        self.servers_file = 'servers.txt'
        self.db_file = 'discord_bot.db'
        
        if not self.gemini_api_key:
            logger.warning('⚠️ GEMINI_API_KEY is not set. hCaptcha solving may not work properly.')
            logger.warning('💡 Get your API key from: https://aistudio.google.com/apikey')

def check_port_in_use(port: int) -> bool:
    """Check if a port is in use"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.connect(('127.0.0.1', port))
            return True
        except (ConnectionRefusedError, OSError):
            return False

class DatabaseManager:
    """Handle SQLite database operations"""
    def __init__(self, db_path: str):
        self.db_path = db_path
        self.init_database()
    
    def init_database(self):
        conn = sqlite3.connect(self.db_path)
        cursor = conn.cursor()
        
        cursor.execute('''
            CREATE TABLE IF NOT EXISTS logins (
                email TEXT PRIMARY KEY,
                mail_password TEXT,
                discord_password TEXT,
                last_login TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        ''')
        
        cursor.execute('''
            CREATE TABLE IF NOT EXISTS server_joins (
                email TEXT,
                server_name TEXT,
                joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY(email, server_name)
            )
        ''')
        
        conn.commit()
        conn.close()
    
    def save_login(self, email: str, mail_password: str, discord_password: str):
        conn = sqlite3.connect(self.db_path)
        cursor = conn.cursor()
        cursor.execute('''
            INSERT OR REPLACE INTO logins 
            (email, mail_password, discord_password, last_login) 
            VALUES (?, ?, ?, datetime('now'))
        ''', (email, mail_password, discord_password))
        conn.commit()
        conn.close()
    
    def save_server_join(self, email: str, server_name: str):
        conn = sqlite3.connect(self.db_path)
        cursor = conn.cursor()
        cursor.execute('''
            INSERT OR IGNORE INTO server_joins 
            (email, server_name, joined_at) 
            VALUES (?, ?, datetime('now'))
        ''', (email, server_name))
        conn.commit()
        conn.close()

class DiscordAccount:
    """Represents a Discord account"""
    def __init__(self, email: str, mail_password: str, discord_password: str):
        self.email = email
        self.mail_password = mail_password
        self.discord_password = discord_password

class DiscordServer:
    """Represents a Discord server"""
    def __init__(self, name: str, url: str):
        self.name = name
        self.url = url

class HCaptchaSolver:
    """Handle hCaptcha solving using hcaptcha-challenger"""
    def __init__(self):
        self.agent_config = AgentConfig()
    
    async def solve(self, page: Page) -> bool:
        """Detect and solve hCaptcha if present"""
        try:
            logger.info('🔍 Checking for hCaptcha...')
            
            try:
                await page.wait_for_selector('iframe[src*="hcaptcha.com"]', timeout=5000)
                logger.info('🧩 hCaptcha detected!')
            except:
                logger.info('✅ No hCaptcha detected')
                return True
            
            logger.info('🤖 Starting AI-based hCaptcha solver...')
            agent = AgentV(page=page, agent_config=self.agent_config)
            
            logger.info('🖱️ Clicking hCaptcha checkbox...')
            await agent.robotic_arm.click_checkbox()
            
            logger.info('⏳ Waiting for challenge to load...')
            await agent.wait_for_challenge()
            
            if agent.cr_list:
                logger.info('✅ hCaptcha solved successfully!')
                return True
            else:
                logger.warning('⚠️ No captcha response received, but process completed')
                await asyncio.sleep(3)
                return True
                    
        except Exception as e:
            logger.error(f'❌ Error solving hCaptcha: {str(e)}')
            return False

class GMXHandler:
    """Handle GMX email verification"""
    async def verify_email(self, context: BrowserContext, account: DiscordAccount) -> bool:
        """Open new window for GMX verification"""
        gmx_page = None
        try:
            logger.info('📧 Opening GMX in new window for email verification...')
            
            # Create NEW WINDOW for GMX
            gmx_page = await context.new_page()
            await gmx_page.set_viewport_size({"width": 1920, "height": 1080})
            logger.info('🪟 Opened new GMX window')
            
            # Navigate to GMX
            logger.info('🌐 Navigating to GMX.com...')
            await gmx_page.goto('https://www.gmx.com', wait_until='networkidle')
            await asyncio.sleep(5)
            
            # Accept cookies if present (wait up to 15 seconds)
            cookie_accepted = await self._handle_cookies(gmx_page)
            if cookie_accepted:
                logger.info('✅ Cookies accepted successfully')
            else:
                logger.info('⚠️ No cookie dialog detected, continuing...')
            
            # Click login button
            if not await self._click_login_button(gmx_page):
                logger.error('❌ Could not find login button')
                await gmx_page.close()
                return False
            
            # Fill credentials
            if not await self._fill_credentials(gmx_page, account):
                logger.error('❌ Could not fill credentials')
                await gmx_page.close()
                return False
            
            # Submit form
            if not await self._submit_form(gmx_page):
                logger.error('❌ Could not submit form')
                await gmx_page.close()
                return False
            
            # Wait for inbox
            logger.info('⏳ Waiting for GMX inbox to load...')
            await asyncio.sleep(5)
            
            # Find and click LAST Discord verification email
            verification_success = await self._find_last_discord_email(gmx_page)
            
            if verification_success:
                logger.info('✅ Email verification completed successfully!')
                await gmx_page.close()
                logger.info('🗂️ Closed GMX window')
                return True
            else:
                logger.error('❌ Failed to find Discord verification email')
                await gmx_page.close()
                return False
                
        except Exception as e:
            logger.error(f'❌ Error in GMX verification: {str(e)}')
            if gmx_page and not gmx_page.is_closed():
                await gmx_page.close()
            return False
    
    async def _handle_cookies(self, page: Page) -> bool:
        """Handle cookie consent with proper wait"""
        try:
            logger.info('🍪 Waiting for cookie dialog (15 seconds)...')
            await asyncio.sleep(15)
            
            # Try to find and click accept button using JavaScript
            js_code = """
                const acceptButton = document.getElementById('onetrust-accept-btn-handler');
                if (acceptButton) {
                    acceptButton.click();
                    console.log('Button clicked!');
                    return true;
                } else {
                    console.log('Button not found.');
                    return false;
                }
            """
            
            result = await page.evaluate(js_code)
            
            if result:
                logger.info('✅ Cookie accept button clicked via JavaScript')
                await asyncio.sleep(2)
                return True
            else:
                logger.warning('⚠️ Cookie accept button not found')
                return False
                
        except Exception as e:
            logger.warning(f'⚠️ Cookie handling error: {str(e)}')
            return False
    
    async def _click_login_button(self, page: Page) -> bool:
        """Click the login button"""
        logger.info('🔑 Clicking login button...')
        selectors = [
            'a[aria-label="Log in"]',
            'a[href*="login"]',
            'button:has-text("Log in")',
            'a:has-text("Log in")',
            '#login-button'
        ]
        
        for selector in selectors:
            try:
                element = await page.query_selector(selector)
                if element and await element.is_visible():
                    await element.click()
                    logger.info(f'✅ Clicked login using: {selector}')
                    await asyncio.sleep(3)
                    return True
            except:
                continue
        
        logger.error('❌ Could not find login button')
        return False
    
    async def _fill_credentials(self, page: Page, account: DiscordAccount) -> bool:
        """Fill login credentials"""
        try:
            logger.info('📝 Filling login credentials...')
            
            # Email
            email_selectors = [
                '#login-email',
                'input[name="username"]',
                'input[type="email"]',
                'input[placeholder*="email" i]'
            ]
            
            email_filled = False
            for selector in email_selectors:
                try:
                    element = await page.query_selector(selector)
                    if element:
                        await page.fill(selector, account.email)
                        logger.info(f'✅ Filled email using: {selector}')
                        email_filled = True
                        break
                except:
                    continue
            
            if not email_filled:
                logger.error('❌ Could not fill email')
                return False
            
            # Password
            password_selectors = [
                '#login-password',
                'input[name="password"]',
                'input[type="password"]'
            ]
            
            password_filled = False
            for selector in password_selectors:
                try:
                    element = await page.query_selector(selector)
                    if element:
                        await page.fill(selector, account.mail_password)
                        logger.info(f'✅ Filled password using: {selector}')
                        password_filled = True
                        break
                except:
                    continue
            
            return password_filled
            
        except Exception as e:
            logger.error(f'❌ Error filling credentials: {str(e)}')
            return False
    
    async def _submit_form(self, page: Page) -> bool:
        """Submit the login form"""
        try:
            logger.info('📤 Submitting login form...')
            submit_selectors = [
                'button[type="submit"]',
                'button:has-text("Log in")',
                'button:has-text("Sign in")',
                '#login-submit'
            ]
            
            for selector in submit_selectors:
                try:
                    element = await page.query_selector(selector)
                    if element:
                        await element.click()
                        logger.info(f'✅ Clicked submit using: {selector}')
                        return True
                except:
                    continue
            
            # Fallback: press Enter
            await page.press('input[type="password"]', 'Enter')
            logger.info('✅ Submitted via Enter key')
            return True
            
        except Exception as e:
            logger.error(f'❌ Error submitting form: {str(e)}')
            return False
    
    async def _find_last_discord_email(self, page: Page) -> bool:
        """Find and click the LAST (most recent) Discord email"""
        logger.info('🔍 Looking for the LAST Discord verification email...')
        
        max_attempts = 6
        for attempt in range(1, max_attempts + 1):
            logger.info(f'📧 Attempt {attempt}/{max_attempts} to find Discord email')
            
            try:
                # Wait a bit for emails to load
                await asyncio.sleep(2)
                
                # Try multiple selectors for email rows
                email_selectors = [
                    'tr[class*="mail"]',
                    'tr[data-oao-mailid]',
                    '.mail-row',
                    '[data-testid*="mail"]'
                ]
                
                email_rows = []
                for selector in email_selectors:
                    try:
                        rows = await page.query_selector_all(selector)
                        if rows:
                            email_rows = rows
                            logger.info(f'🔍 Found {len(email_rows)} email rows using: {selector}')
                            break
                    except:
                        continue
                
                if not email_rows:
                    logger.warning('⚠️ No email rows found')
                    if attempt < max_attempts:
                        await page.reload(wait_until='networkidle')
                        await asyncio.sleep(3)
                        continue
                    return False
                
                # Find the FIRST Discord email (which is the LAST/most recent)
                discord_email = None
                for row in email_rows:
                    try:
                        text = await row.inner_text()
                        if 'discord' in text.lower():
                            discord_email = row
                            logger.info('📧 Found Discord email (most recent)!')
                            break
                    except:
                        continue
                
                if discord_email:
                    await discord_email.click()
                    logger.info('✅ Clicked on Discord email')
                    await asyncio.sleep(3)
                    
                    # Look for verification link
                    return await self._click_verification_link(page)
                
                # If not found, refresh and try again
                if attempt < max_attempts:
                    logger.info('🔄 Discord email not found, refreshing...')
                    await page.reload(wait_until='networkidle')
                    await asyncio.sleep(3)
                    
            except Exception as e:
                logger.error(f'❌ Error searching for email: {str(e)}')
        
        return False
    
    async def _click_verification_link(self, page: Page) -> bool:
        """Click the verification link in email"""
        try:
            logger.info('🔗 Looking for verification link...')
            await asyncio.sleep(2)
            
            # Try different link selectors
            link_selectors = [
                'a:has-text("Verify Login")',
                'a:has-text("Verify")',
                'a:has-text("Confirm")',
                'a[href*="discord.com"]',
                'td[bgcolor="#5865f2"] a',
                'a[href*="verify"]'
            ]
            
            for selector in link_selectors:
                try:
                    link = await page.query_selector(selector)
                    if link:
                        logger.info(f'🔗 Found verification link using: {selector}')
                        await link.click()
                        logger.info('✅ Clicked verification link')
                        await asyncio.sleep(5)
                        
                        # Handle any authorization page
                        await self._handle_authorization_page(page)
                        return True
                except:
                    continue
            
            logger.warning('⚠️ Verification link not found')
            return False
            
        except Exception as e:
            logger.error(f'❌ Error clicking verification link: {str(e)}')
            return False
    
    async def _handle_authorization_page(self, page: Page) -> bool:
        """Handle Discord authorization page"""
        try:
            logger.info('⏳ Checking for Discord authorization page...')
            await asyncio.sleep(3)
            
            # Check all pages in context for Discord auth
            pages = page.context.pages
            for p in pages:
                try:
                    if 'discord.com' in p.url:
                        logger.info('🔄 Found Discord authorization page')
                        
                        # Check if already authorized
                        page_text = await p.evaluate('() => document.body.innerText')
                        if 'already authorized' in page_text.lower() or 'ip address authorized' in page_text.lower():
                            logger.info('✅ Account already authorized!')
                            return True
                        
                        # Look for authorize button
                        auth_selectors = [
                            'button:has-text("Authorize")',
                            'button:has-text("Confirm")',
                            'button:has-text("Log In")'
                        ]
                        
                        for selector in auth_selectors:
                            try:
                                auth_button = await p.query_selector(selector)
                                if auth_button:
                                    await auth_button.click()
                                    logger.info('✅ Clicked authorization button')
                                    await asyncio.sleep(3)
                                    return True
                            except:
                                continue
                        
                        return True
                except:
                    continue
            
            return True
            
        except Exception as e:
            logger.error(f'❌ Error handling authorization: {str(e)}')
            return True  # Continue anyway

class DiscordBot:
    """Main Discord automation bot"""
    def __init__(self, config: Config):
        self.config = config
        self.db = DatabaseManager(config.db_file)
        self.captcha_solver = HCaptchaSolver()
        self.gmx_handler = GMXHandler()
        self.accounts = self._load_accounts()
        self.servers = self._load_servers()
    
    def _load_accounts(self) -> List[DiscordAccount]:
        """Load accounts from JSON file"""
        try:
            with open(self.config.accounts_file, 'r') as f:
                accounts_data = json.load(f)
            
            accounts = [DiscordAccount(**data) for data in accounts_data]
            logger.info(f'📋 Loaded {len(accounts)} accounts')
            return accounts
        except FileNotFoundError:
            logger.error(f'❌ Accounts file {self.config.accounts_file} not found')
            return []
        except Exception as e:
            logger.error(f'❌ Error loading accounts: {str(e)}')
            return []
    
    def _load_servers(self) -> List[DiscordServer]:
        """Load servers from text file"""
        try:
            servers = []
            with open(self.config.servers_file, 'r') as f:
                for line in f:
                    line = line.strip()
                    if line:
                        parts = line.split(' ', 1)
                        if len(parts) == 2:
                            servers.append(DiscordServer(parts[0], parts[1]))
            
            logger.info(f'🌐 Loaded {len(servers)} servers')
            return servers
        except FileNotFoundError:
            logger.error(f'❌ Servers file {self.config.servers_file} not found')
            return []
        except Exception as e:
            logger.error(f'❌ Error loading servers: {str(e)}')
            return []
    
    async def join_discord_servers(self, page: Page, account: DiscordAccount) -> None:
        """Join Discord servers after successful login"""
        logger.info(f'🎮 Ready to join Discord servers for {account.email}')
        logger.info('📝 Server joining function - TO BE IMPLEMENTED')
        # TODO: Implement server joining logic here
        pass
    
    async def _check_email_verification_needed(self, page: Page) -> bool:
        """Check if Discord is asking for email verification"""
        try:
            await asyncio.sleep(2)
            page_text = await page.evaluate('() => document.body.innerText')
            
            verification_keywords = [
                'new login location detected',
                'check your e-mail',
                'verify your login'
            ]
            
            for keyword in verification_keywords:
                if keyword in page_text.lower():
                    logger.info(f'🔍 Email verification required: "{keyword}"')
                    return True
            
            return False
        except Exception as e:
            logger.error(f'❌ Error checking for email verification: {str(e)}')
            return False
    
    async def _wait_for_login_result(self, page: Page) -> str:
        """Wait for login outcome: home, captcha, or verification"""
        home_selector = '[aria-label="Home"]'
        captcha_selector = 'iframe[src*="hcaptcha.com"]'
        
        while True:
            if await page.query_selector(home_selector):
                return 'home'
            if await page.query_selector(captcha_selector):
                return 'captcha'
            await asyncio.sleep(0.5)
    
    async def _perform_discord_login(self, page: Page, account: DiscordAccount) -> str:
        """Perform Discord login and return result status"""
        try:
            logger.info(f'➡️ Logging in as {account.email}...')
            
            await page.goto('https://discord.com/login', wait_until='networkidle')
            await page.wait_for_selector('input[name="email"]', timeout=10000)
            await page.fill('input[name="email"]', account.email)
            await page.fill('input[name="password"]', account.discord_password)
            await page.click('button[type="submit"]')
            
            logger.info('⏳ Waiting for login response...')
            
            result = await asyncio.wait_for(
                self._wait_for_login_result(page),
                timeout=15.0
            )
            
            if result == 'home':
                logger.info(f'✅ Logged in successfully!')
                return 'success'
            
            elif result == 'captcha':
                logger.info('🧩 Captcha detected, solving...')
                if await self.captcha_solver.solve(page):
                    logger.info('✅ Captcha solved!')
                    await asyncio.sleep(3)
                    
                    if await page.query_selector('[aria-label="Home"]'):
                        return 'success'
                    else:
                        return 'verify_needed'
                else:
                    return 'captcha_failed'
            
            return 'unknown'
            
        except asyncio.TimeoutError:
            if await page.query_selector('[aria-label="Home"]'):
                return 'success'
            return 'timeout'
        except Exception as e:
            logger.error(f'❌ Login error: {str(e)}')
            return 'error'
    
    async def _process_account_login(self, context: BrowserContext, account: DiscordAccount) -> bool:
        """Process complete login flow for an account"""
        discord_page = None
        
        try:
            # Open Discord window
            discord_page = await context.new_page()
            await discord_page.set_viewport_size({"width": 1920, "height": 1080})
            logger.info(f'🪟 Opened Discord window for {account.email}')
            
            # Attempt login
            login_result = await self._perform_discord_login(discord_page, account)
            
            if login_result == 'success':
                # Check if email verification is needed
                if await self._check_email_verification_needed(discord_page):
                    logger.info('📧 Email verification detected, keeping Discord window open...')
                    
                    # Verify via GMX in new window
                    if await self.gmx_handler.verify_email(context, account):
                        logger.info('✅ Email verified! Opening new Discord window for re-login...')
                        
                        # Close old Discord window
                        await discord_page.close()
                        logger.info('🗂️ Closed old Discord window')
                        
                        # Open NEW Discord window for re-login
                        discord_page = await context.new_page()
                        await discord_page.set_viewport_size({"width": 1920, "height": 1080})
                        logger.info('🪟 Opened new Discord window for re-login')
                        
                        # Re-login
                        login_result = await self._perform_discord_login(discord_page, account)
                        
                        if login_result == 'success':
                            logger.info('✅ Successfully re-logged in!')
                            await self.join_discord_servers(discord_page, account)
                            self.db.save_login(account.email, account.mail_password, account.discord_password)
                            logger.info(f'🎉 Account {account.email} processed successfully!')
                            return True
                        else:
                            logger.error('❌ Re-login failed')
                            await discord_page.close()
                            return False
                    else:
                        logger.error('❌ Email verification failed')
                        await discord_page.close()
                        return False
                else:
                    # No verification needed
                    await self.join_discord_servers(discord_page, account)
                    self.db.save_login(account.email, account.mail_password, account.discord_password)
                    logger.info(f'🎉 Account {account.email} processed successfully!')
                    return True
            
            elif login_result == 'verify_needed':
                logger.info('📧 Email verification needed after captcha...')
                
                if await self.gmx_handler.verify_email(context, account):
                    await discord_page.close()
                    
                    # Re-login in new window
                    discord_page = await context.new_page()
                    await discord_page.set_viewport_size({"width": 1920, "height": 1080})
                    
                    login_result = await self._perform_discord_login(discord_page, account)
                    if login_result == 'success':
                        await self.join_discord_servers(discord_page, account)
                        self.db.save_login(account.email, account.mail_password, account.discord_password)
                        return True
                
                await discord_page.close()
                return False
            
            else:
                logger.error(f'❌ Login failed with status: {login_result}')
                await discord_page.close()
                return False
                
        except Exception as e:
            logger.error(f'❌ Error processing account: {str(e)}')
            if discord_page and not discord_page.is_closed():
                await discord_page.close()
            return False
    
    async def process_account(self, context: BrowserContext, account: DiscordAccount) -> None:
        """Process a single account with retry logic"""
        max_attempts = 3
        
        for attempt in range(1, max_attempts + 1):
            logger.info(f'🔄 Attempt {attempt}/{max_attempts} for {account.email}')
            
            if await self._process_account_login(context, account):
                logger.info(f'✅ Discord window remains open for {account.email}')
                return
            
            if attempt < max_attempts:
                logger.info(f'⏳ Waiting 5 seconds before retry...')
                await asyncio.sleep(5)
        
        logger.error(f'❌ All attempts failed for {account.email}')
    
    async def run(self) -> None:
        """Main execution method"""
        if not self.accounts:
            logger.error('❌ No accounts loaded')
            return
        
        if not check_port_in_use(self.config.chrome_port):
            logger.error('=' * 60)
            logger.error(f'❌ Chrome is NOT running on port {self.config.chrome_port}!')
            logger.error('Start Chrome with:')
            logger.error(f'/Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --remote-debugging-port={self.config.chrome_port} --user-data-dir=./chrome_bot_profile')
            logger.error('=' * 60)
            return
        
        logger.info(f'🚀 Starting with {len(self.accounts)} accounts')
        logger.info(f'✅ Chrome detected on port {self.config.chrome_port}')
        
        try:
            async with async_playwright() as p:
                browser = await p.chromium.connect_over_cdp(self.config.cdp_endpoint)
                logger.info('✅ Connected to existing Chrome!')
                
                context = browser.contexts[0]
                logger.info(f'✅ Using browser context with {len(context.pages)} pages')
                
                for i, account in enumerate(self.accounts):
                    await self.process_account(context, account)
                    
                    if i < len(self.accounts) - 1:
                        logger.info('⏳ Waiting 10 seconds before next account...')
                        await asyncio.sleep(10)
                
                logger.info('🎉 All accounts processed!')
                logger.info('✋ Press Ctrl+C to exit')
                
                await asyncio.sleep(3600)
                
        except KeyboardInterrupt:
            logger.info('⚠️ Interrupted by user')
        except Exception as e:
            logger.error(f'❌ Error: {str(e)}')

async def main():
    """Main entry point"""
    try:
        config = Config()
        bot = DiscordBot(config)
        await bot.run()
    except Exception as e:
        logger.error(f'❌ Fatal error: {str(e)}')

if __name__ == "__main__":
    if not Path('accounts.json').exists():
        with open('accounts.json', 'w') as f:
            json.dump([{
                "email": "example@gmx.com",
                "mail_password": "mail_password",
                "discord_password": "discord_password"
            }], f, indent=2)
        logger.info('📋 Created example accounts.json')
    
    if not Path('servers.txt').exists():
        with open('servers.txt', 'w') as f:
            f.write("ServerName1 https://discord.gg/invite1\n")
        logger.info('🌐 Created example servers.txt')
    
    asyncio.run(main())