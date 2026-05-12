use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

declare_id!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

#[program]
pub mod inuka_pay {
    use super::*;

    // ─── Chama Management ──────────────────────────────────────────

    pub fn create_chama(
        ctx: Context<CreateChama>,
        name: String,
        description: String,
        invite_code: String,
    ) -> Result<()> {
        let chama = &mut ctx.accounts.chama;
        chama.name = name;
        chama.description = description;
        chama.invite_code = invite_code.clone();
        chama.creator = ctx.accounts.creator.key();
        chama.total_contributions = 0;
        chama.member_count = 1;
        chama.bump = ctx.bumps.chama;

        // Create the chama's treasury token account
        let seeds = &[b"chama", invite_code.as_bytes(), &[chama.bump]];
        let signer_seeds = &[&seeds[..]];
        let cpi_accounts = anchor_spl::associated_token::Create {
            payer: ctx.accounts.creator.to_account_info(),
            associated_token: ctx.accounts.treasury.to_account_info(),
            authority: chama.to_account_info(),
            mint: ctx.accounts.pusd_mint.to_account_info(),
            system_program: ctx.accounts.system_program.to_account_info(),
            token_program: ctx.accounts.token_program.to_account_info(),
        };
        anchor_spl::associated_token::create(
            CpiContext::new_with_signer(
                ctx.accounts.associated_token_program.to_account_info(),
                cpi_accounts,
                signer_seeds,
            ),
        )?;

        // Automatically add creator as first member
        let member = &mut ctx.accounts.member;
        member.chama = chama.key();
        member.user = ctx.accounts.creator.key();
        member.role = Role::Admin;
        member.bump = ctx.bumps.member;

        emit!(ChamaCreated {
            chama: chama.key(),
            creator: ctx.accounts.creator.key(),
            invite_code,
        });

        Ok(())
    }

    pub fn join_chama(ctx: Context<JoinChama>) -> Result<()> {
        let chama = &mut ctx.accounts.chama;
        let member = &mut ctx.accounts.member;

        require!(
            chama.invite_code == ctx.accounts.invite_code_param.clone(),
            InukaError::InvalidInviteCode
        );
        member.chama = chama.key();
        member.user = ctx.accounts.user.key();
        member.role = Role::Member;
        member.bump = ctx.bumps.member;
        chama.member_count += 1;

        emit!(MemberJoined {
            chama: chama.key(),
            user: ctx.accounts.user.key(),
        });

        Ok(())
    }

    pub fn contribute(ctx: Context<Contribute>, amount: u64) -> Result<()> {
        // Transfer PUSD from user to chama treasury
        let cpi_accounts = Transfer {
            from: ctx.accounts.user_ata.to_account_info(),
            to: ctx.accounts.treasury.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        };
        token::transfer(CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            cpi_accounts,
        ), amount)?;

        let chama = &mut ctx.accounts.chama;
        chama.total_contributions += amount;

        emit!(Contribution {
            chama: chama.key(),
            user: ctx.accounts.user.key(),
            amount,
        });

        Ok(())
    }

    // ─── Loans ─────────────────────────────────────────────────────

    pub fn request_loan(
        ctx: Context<RequestLoan>,
        amount: u64,
        duration_months: u8,
    ) -> Result<()> {
        let chama = &ctx.accounts.chama;
        let loan = &mut ctx.accounts.loan;

        // Simple loan index based on PDA seed; store next index in chama?
        // Here we use a fixed loan counter for simplicity.
        loan.chama = chama.key();
        loan.borrower = ctx.accounts.borrower.key();
        loan.amount = amount;
        loan.duration_months = duration_months;
        loan.approvals_required = (chama.member_count as f64 * 0.51).ceil() as u8;
        loan.approvals_received = 0;
        loan.amount_repaid = 0;
        loan.status = LoanStatus::Pending;
        loan.bump = ctx.bumps.loan;

        emit!(LoanRequested {
            loan: loan.key(),
            borrower: ctx.accounts.borrower.key(),
            amount,
        });

        Ok(())
    }

    pub fn vote_loan(ctx: Context<VoteLoan>, approve: bool) -> Result<()> {
        let loan = &mut ctx.accounts.loan;
        require!(
            loan.status == LoanStatus::Pending,
            InukaError::LoanNotPending
        );
        require!(
            loan.borrower != ctx.accounts.voter.key(),
            InukaError::CannotVoteOwnLoan
        );

        loan.approvals_received += if approve { 1 } else { 0 };

        if loan.approvals_received >= loan.approvals_required {
            loan.status = LoanStatus::Approved;
        }

        emit!(LoanVoted {
            loan: loan.key(),
            voter: ctx.accounts.voter.key(),
            approve,
        });

        Ok(())
    }

    pub fn disburse_loan(ctx: Context<DisburseLoan>) -> Result<()> {
        let loan = &mut ctx.accounts.loan;
        require!(
            loan.status == LoanStatus::Approved,
            InukaError::LoanNotApproved
        );
        require!(
            loan.borrower == ctx.accounts.borrower.key(),
            InukaError::Unauthorized
        );

        // Transfer from chama treasury to borrower
        let seeds = &[b"chama", ctx.accounts.chama.invite_code.as_bytes(), &[ctx.accounts.chama.bump]];
        let signer_seeds = &[&seeds[..]];

        let cpi_accounts = Transfer {
            from: ctx.accounts.treasury.to_account_info(),
            to: ctx.accounts.borrower_ata.to_account_info(),
            authority: ctx.accounts.chama.to_account_info(),
        };
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                signer_seeds,
            ),
            loan.amount,
        )?;

        loan.status = LoanStatus::Active;

        emit!(LoanDisbursed {
            loan: loan.key(),
            borrower: ctx.accounts.borrower.key(),
            amount: loan.amount,
        });

        Ok(())
    }

    pub fn repay_loan(ctx: Context<RepayLoan>, amount: u64) -> Result<()> {
        let loan = &mut ctx.accounts.loan;
        require!(
            loan.status == LoanStatus::Active,
            InukaError::LoanNotActive
        );
        require!(
            loan.borrower == ctx.accounts.borrower.key(),
            InukaError::Unauthorized
        );

        // Transfer from borrower to treasury
        let cpi_accounts = Transfer {
            from: ctx.accounts.borrower_ata.to_account_info(),
            to: ctx.accounts.treasury.to_account_info(),
            authority: ctx.accounts.borrower.to_account_info(),
        };
        token::transfer(CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            cpi_accounts,
        ), amount)?;

        loan.amount_repaid += amount;
        if loan.amount_repaid >= loan.amount {
            loan.status = LoanStatus::Repaid;
        }

        emit!(LoanRepaid {
            loan: loan.key(),
            borrower: ctx.accounts.borrower.key(),
            amount,
        });

        Ok(())
    }

    // ─── Campaigns / Fundraising ────────────────────────────────────

    pub fn create_campaign(
        ctx: Context<CreateCampaign>,
        title: String,
        campaign_code: String,
        target_amount: u64,
        duration_days: u32,
    ) -> Result<()> {
        let campaign = &mut ctx.accounts.campaign;
        campaign.title = title;
        campaign.campaign_code = campaign_code.clone();
        campaign.creator = ctx.accounts.creator.key();
        campaign.target_amount = target_amount;
        campaign.raised = 0;
        campaign.donor_count = 0;
        campaign.claimed = false;
        campaign.bump = ctx.bumps.campaign;

        // Create treasury ATA for the campaign
        let seeds = &[b"campaign", campaign_code.as_bytes(), &[campaign.bump]];
        let signer_seeds = &[&seeds[..]];
        let cpi_accounts = anchor_spl::associated_token::Create {
            payer: ctx.accounts.creator.to_account_info(),
            associated_token: ctx.accounts.treasury.to_account_info(),
            authority: campaign.to_account_info(),
            mint: ctx.accounts.pusd_mint.to_account_info(),
            system_program: ctx.accounts.system_program.to_account_info(),
            token_program: ctx.accounts.token_program.to_account_info(),
        };
        anchor_spl::associated_token::create(
            CpiContext::new_with_signer(
                ctx.accounts.associated_token_program.to_account_info(),
                cpi_accounts,
                signer_seeds,
            ),
        )?;

        emit!(CampaignCreated {
            campaign: campaign.key(),
            creator: ctx.accounts.creator.key(),
            campaign_code,
        });

        Ok(())
    }

    pub fn donate(ctx: Context<Donate>, amount: u64) -> Result<()> {
        let cpi_accounts = Transfer {
            from: ctx.accounts.donor_ata.to_account_info(),
            to: ctx.accounts.treasury.to_account_info(),
            authority: ctx.accounts.donor.to_account_info(),
        };
        token::transfer(CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            cpi_accounts,
        ), amount)?;

        let campaign = &mut ctx.accounts.campaign;
        campaign.raised += amount;
        campaign.donor_count += 1;

        emit!(Donation {
            campaign: campaign.key(),
            donor: ctx.accounts.donor.key(),
            amount,
        });

        Ok(())
    }

    pub fn claim_campaign(ctx: Context<ClaimCampaign>) -> Result<()> {
        let campaign = &mut ctx.accounts.campaign;
        require!(!campaign.claimed, InukaError::AlreadyClaimed);
        require!(
            campaign.creator == ctx.accounts.creator.key(),
            InukaError::Unauthorized
        );

        let seeds = &[b"campaign", campaign.campaign_code.as_bytes(), &[campaign.bump]];
        let signer_seeds = &[&seeds[..]];

        let cpi_accounts = Transfer {
            from: ctx.accounts.treasury.to_account_info(),
            to: ctx.accounts.creator_ata.to_account_info(),
            authority: campaign.to_account_info(),
        };
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                signer_seeds,
            ),
            campaign.raised,
        )?;

        campaign.claimed = true;

        emit!(CampaignClaimed {
            campaign: campaign.key(),
            creator: ctx.accounts.creator.key(),
            amount: campaign.raised,
        });

        Ok(())
    }
}

// ─── Accounts & Structs ────────────────────────────────────────

#[account]
pub struct Chama {
    pub name: String,
    pub description: String,
    pub invite_code: String,
    pub creator: Pubkey,
    pub total_contributions: u64,
    pub member_count: u32,
    pub bump: u8,
}

#[account]
pub struct Member {
    pub chama: Pubkey,
    pub user: Pubkey,
    pub role: Role,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum Role {
    Member,
    Admin,
}

#[account]
pub struct Loan {
    pub chama: Pubkey,
    pub borrower: Pubkey,
    pub amount: u64,
    pub duration_months: u8,
    pub approvals_required: u8,
    pub approvals_received: u8,
    pub amount_repaid: u64,
    pub status: LoanStatus,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum LoanStatus {
    Pending,
    Approved,
    Active,
    Repaid,
    Defaulted,
}

#[account]
pub struct Campaign {
    pub title: String,
    pub campaign_code: String,
    pub creator: Pubkey,
    pub target_amount: u64,
    pub raised: u64,
    pub donor_count: u32,
    pub claimed: bool,
    pub bump: u8,
}

// ─── Contexts ─────────────────────────────────────────────────

#[derive(Accounts)]
#[instruction(name: String, description: String, invite_code: String)]
pub struct CreateChama<'info> {
    #[account(
        init,
        payer = creator,
        space = 8 + 64 + 256 + 32 + 32 + 8 + 4 + 1,
        seeds = [b"chama", invite_code.as_bytes()],
        bump
    )]
    pub chama: Account<'info, Chama>,

    #[account(
        init,
        payer = creator,
        space = 8 + 32 + 32 + 1 + 1,
        seeds = [b"member", chama.key().as_ref(), creator.key().as_ref()],
        bump
    )]
    pub member: Account<'info, Member>,

    /// CHECK: created by program
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,

    #[account(mut)]
    pub creator: Signer<'info>,
    pub pusd_mint: Account<'info, anchor_spl::token::Mint>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, anchor_spl::associated_token::AssociatedToken>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
#[instruction(invite_code_param: String)]
pub struct JoinChama<'info> {
    #[account(mut, seeds = [b"chama", invite_code_param.as_bytes()], bump)]
    pub chama: Account<'info, Chama>,

    #[account(
        init,
        payer = user,
        space = 8 + 32 + 32 + 1 + 1,
        seeds = [b"member", chama.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub member: Account<'info, Member>,

    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
    /// The invite code passed by the caller (used to derive chama PDA)
    pub invite_code_param: String,
}

#[derive(Accounts)]
pub struct Contribute<'info> {
    #[account(mut, seeds = [b"chama", chama.invite_code.as_bytes()], bump)]
    pub chama: Account<'info, Chama>,

    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut)]
    pub user_ata: Account<'info, TokenAccount>,
    #[account(mut)]
    pub treasury: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct RequestLoan<'info> {
    #[account(seeds = [b"chama", chama.invite_code.as_bytes()], bump)]
    pub chama: Account<'info, Chama>,

    #[account(
        init,
        payer = borrower,
        space = 8 + 32 + 32 + 8 + 1 + 1 + 1 + 8 + 1 + 1,
        seeds = [b"loan", chama.key().as_ref(), &[loan_counter(&chama.key())?]],
        bump
    )]
    pub loan: Account<'info, Loan>,

    #[account(mut)]
    pub borrower: Signer<'info>,
    pub system_program: Program<'info, System>,
}

fn loan_counter(chama: &Pubkey) -> Result<u8> {
    // In a real deployment we'd track this in the Chama account.
    // For simplicity, we just derive a fixed seed (0).
    Ok(0)
}

#[derive(Accounts)]
pub struct VoteLoan<'info> {
    #[account(seeds = [b"chama", chama.invite_code.as_bytes()], bump)]
    pub chama: Account<'info, Chama>,

    #[account(mut, seeds = [b"loan", chama.key().as_ref(), &[0]], bump)]
    pub loan: Account<'info, Loan>,

    pub voter: Signer<'info>,
}

#[derive(Accounts)]
pub struct DisburseLoan<'info> {
    #[account(seeds = [b"chama", chama.invite_code.as_bytes()], bump)]
    pub chama: Account<'info, Chama>,

    #[account(mut, seeds = [b"loan", chama.key().as_ref(), &[0]], bump)]
    pub loan: Account<'info, Loan>,

    #[account(mut)]
    pub borrower: Signer<'info>,
    #[account(mut)]
    pub borrower_ata: Account<'info, TokenAccount>,
    #[account(mut)]
    pub treasury: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct RepayLoan<'info> {
    #[account(seeds = [b"chama", chama.invite_code.as_bytes()], bump)]
    pub chama: Account<'info, Chama>,

    #[account(mut, seeds = [b"loan", chama.key().as_ref(), &[0]], bump)]
    pub loan: Account<'info, Loan>,

    #[account(mut)]
    pub borrower: Signer<'info>,
    #[account(mut)]
    pub borrower_ata: Account<'info, TokenAccount>,
    #[account(mut)]
    pub treasury: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(title: String, campaign_code: String, target_amount: u64, duration_days: u32)]
pub struct CreateCampaign<'info> {
    #[account(
        init,
        payer = creator,
        space = 8 + 64 + 32 + 32 + 8 + 8 + 4 + 1 + 1,
        seeds = [b"campaign", campaign_code.as_bytes()],
        bump
    )]
    pub campaign: Account<'info, Campaign>,

    /// CHECK: created by program
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,

    #[account(mut)]
    pub creator: Signer<'info>,
    pub pusd_mint: Account<'info, anchor_spl::token::Mint>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, anchor_spl::associated_token::AssociatedToken>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Donate<'info> {
    #[account(mut, seeds = [b"campaign", campaign.campaign_code.as_bytes()], bump)]
    pub campaign: Account<'info, Campaign>,

    #[account(mut)]
    pub donor: Signer<'info>,
    #[account(mut)]
    pub donor_ata: Account<'info, TokenAccount>,
    #[account(mut)]
    pub treasury: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimCampaign<'info> {
    #[account(mut, seeds = [b"campaign", campaign.campaign_code.as_bytes()], bump)]
    pub campaign: Account<'info, Campaign>,

    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut)]
    pub creator_ata: Account<'info, TokenAccount>,
    #[account(mut)]
    pub treasury: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

// ─── Events ─────────────────────────────────────────────────────

#[event]
pub struct ChamaCreated {
    pub chama: Pubkey,
    pub creator: Pubkey,
    pub invite_code: String,
}

#[event]
pub struct MemberJoined {
    pub chama: Pubkey,
    pub user: Pubkey,
}

#[event]
pub struct Contribution {
    pub chama: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
}

#[event]
pub struct LoanRequested {
    pub loan: Pubkey,
    pub borrower: Pubkey,
    pub amount: u64,
}

#[event]
pub struct LoanVoted {
    pub loan: Pubkey,
    pub voter: Pubkey,
    pub approve: bool,
}

#[event]
pub struct LoanDisbursed {
    pub loan: Pubkey,
    pub borrower: Pubkey,
    pub amount: u64,
}

#[event]
pub struct LoanRepaid {
    pub loan: Pubkey,
    pub borrower: Pubkey,
    pub amount: u64,
}

#[event]
pub struct CampaignCreated {
    pub campaign: Pubkey,
    pub creator: Pubkey,
    pub campaign_code: String,
}

#[event]
pub struct Donation {
    pub campaign: Pubkey,
    pub donor: Pubkey,
    pub amount: u64,
}

#[event]
pub struct CampaignClaimed {
    pub campaign: Pubkey,
    pub creator: Pubkey,
    pub amount: u64,
}

// ─── Errors ─────────────────────────────────────────────────────

#[error_code]
pub enum InukaError {
    #[msg("Invalid invite code")]
    InvalidInviteCode,
    #[msg("Loan is not pending")]
    LoanNotPending,
    #[msg("Cannot vote on your own loan")]
    CannotVoteOwnLoan,
    #[msg("Loan is not approved")]
    LoanNotApproved,
    #[msg("Loan is not active")]
    LoanNotActive,
    #[msg("Unauthorised")]
    Unauthorized,
    #[msg("Funds already claimed")]
    AlreadyClaimed,
}