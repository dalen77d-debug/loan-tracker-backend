# Loan Tracker

## Project Proposal

**Passerelles Numériques Cambodia**  
St. 371, Phum Tropeang Chhuk (Borey Sorla), Sangkat Tek Thla, Khan Russey Keo, Phnom Penh  
Email: info@passerellesnumeriques.org  
Phone: +855 (023) 99 55 00

---

## Cover Information

| Item | Details |
|---|---|
| Project title | Loan Tracker |
| Class / Group | WEP A / Group 4 |
| Members and roles | MengHong Khon: Backend · Dalen Somart: Team lead / DevOps · Sreymom Mao: Frontend |
| Follow-up teacher | Yen Yon |
| Date | 22 December 2026 |

## 1. Introduction

Giving loans is a common activity for companies to manage their loan operations efficiently. Lenders need to manage borrower information, loan amounts, interest, payment dates, and remaining balances. Recording this information in notebooks or separate files can make it difficult to find and manage data.

Our team has studied the challenges of loan management, such as incorrect records, difficult interest calculations, late payments, duplicate data, and missing payment history.

Therefore, our team plans to develop **Loan Tracker**, a web application that helps lenders manage borrower information, loans, interest, payments, and reports more easily and efficiently. This proposal explains our project goals, system features, team responsibilities, timeline, and possible risks.

## 2. Problem Statement

Managing loans manually can create several problems for small lenders and loan-management teams. Based on our survey results and problem review, we identified four main challenges.

### Evidence of the Problems

| Problem Area | Evidence |
|---|---|
| Borrower and loan information | Difficult to organize borrower information; records may be incomplete or duplicated; difficult to find and update loan information. |
| Interest and balance calculation | Difficult to calculate interest manually; possible mistakes when calculating total repayment; difficult to know the remaining loan balance. |
| Payment tracking and due dates | Difficult to track repayment history; users may forget payment due dates; difficult to manage partial and overdue payments. |
| Data management and reports | Paper records can be lost or damaged; difficult to keep information secure; time-consuming to prepare financial reports. |

### Impact of These Problems

These challenges may lead to calculation mistakes, wasted time and additional work, lost or incorrect information, and confusion between borrowers and staff. Therefore, we need a simple loan management system that helps users organize borrower information, calculate interest, track repayments, manage due dates, and monitor remaining loan balances accurately.

## 3. Objectives

By the final presentation, Loan Tracker will aim to meet these objectives:

| Objective | How We Will Check It at the Demo |
|---|---|
| Record borrower information | Create a borrower with required details and find that borrower in the borrower list. |
| Record and calculate a loan | Create a loan with an amount, interest rate, and due date; show the calculated amount using the agreed project formula. |
| Track repayments | Add a payment and show the updated amount paid and remaining balance. |
| Find overdue loans and view a summary | Show loans past their due date and display totals for loans and unpaid balances. |

## 4. Proposed Solution

Loan Tracker will be a web application designed for companies to manage their loan operations efficiently. The system will have two types of users: **Company (CO)** and **Administrator (Admin)**. It will help company users manage borrower information, create loan records, calculate interest, record repayments, and monitor overdue loans. Administrators will manage and oversee the system to ensure loan information is organized and accessible. The system will centralize important loan information in one place, reduce manual work, improve data accuracy, and make loan management easier.

### How It Works

1. The Company (CO) or Administrator (Admin) signs in to the system using their account.
2. The Company user registers a borrower by entering basic information such as name and phone number.
3. The Company user creates a loan record for the borrower, including the loan amount, interest rate, start date, and due date.
4. The system automatically calculates the expected repayment using the configured interest formula and displays the loan details.
5. When a borrower makes a repayment, the Company user records the payment date and amount. The system automatically updates the total amount paid and remaining loan balance.
6. The Company user checks the dashboard to monitor total loans, paid amounts, remaining balances, and overdue loans.
7. The Company user can view each loan's payment history to review previous transactions and monitor repayment progress.
8. The Administrator manages and oversees company accounts and system activities.

### Technologies We Plan to Use

| Part | Technology |
|---|---|
| Front-end | HTML, CSS, JavaScript |
| Back-end API | Node.js with Express |
| Database | PostgreSQL |
| API testing | Postman |
| Teamwork and project tracking | GitHub repository and GitHub Projects board |

### Options We Compared

| Option | Good Points | Weak Points |
|---|---|---|
| **A. Paper notebook or spreadsheet** | Easy to start; familiar; low cost. | Users must calculate and update records by hand; information can be missed or duplicated or difficult to find. |
| **B. Use existing loan software** | May already have many useful features for managing loans. | May cost money; may include more features than a small lender needs. |
| **C. Build our own web app (chosen)** | Fits our selected problems; keeps loans and payments information together, and helps us practice web development. | Takes time to build, test, and protect the data. |

We chose option C because it focuses on the main problems identified in our survey and problem review: keeping records accurate, calculating interest, tracking repayments, checking remaining balances, and managing overdue loans. We will keep the first version simple and focus on the most important features, including borrower management, loan management, automatic interest calculation, payment tracking, and a dashboard.

Advanced features such as SMS or Telegram reminders, offline use, multiple currencies, collateral tracking, advanced accounting reports, and detailed audit logs can be considered in the future if time and resources allow.

## 5. Team Roles and Timeline

### Team Roles

| Member | Role | Main Responsibilities |
|---|---|---|
| Menghong Khon | Back-end developer | Build the Express API, database connection, and loan/payment operations. |
| Dalen Somart | Team lead and DevOps | Plan tasks, deploy with AWS, check calculations, and prepare documentation and slides. |
| Sreymom Mao | Front-end developer | Build the pages and forms for borrowers, loans, payments, and the dashboard. |

Each task will have one owner on our GitHub Projects board. Team members will review each other's work and all members will contribute code or documentation.

### Timeline

| Week | Main Work | Result at the End of the Week |
|---|---|---|
| **W51** | Create survey; write the proposal; create the GitHub repository and project board; plan the database and first pages. | Proposal ready for teacher check-in; user research recorded; project tasks assigned. |
| **W52** | Build borrower and loan records; add payment recording; connect the front-end to the API; test important actions and calculations. | A working version can create borrowers and loans, record payments, and update balances. |
| **W53/W1** | Finish the dashboard and overdue list; test the full workflow; fix bugs; prepare slides and practise the demo. | Final working demo, tested project, and presentation ready. |

## 6. Risks

| Risk | Likelihood | Our Plan |
|---|---|---|
| The team may not understand the interest calculation correctly. | Medium | Agree on one simple formula with the teacher before coding; test it with sample values. |
| The front-end and back-end may not connect correctly. | Medium | Test API routes with Postman first, then connect them to the pages. |
| A team member may be absent or fall behind. | Medium | Give every task one owner, write notes on GitHub, and share progress regularly. |
| Loan or borrower information may be changed or exposed by mistake. | Medium | Use login, limit access to the main user, validate inputs, and avoid using real private borrower data in the demo. |

## 7. Conclusion

Loan Tracker aims to solve common problems in managing loans, especially incorrect records, difficult repayment tracking, and missed due dates. Our review shows that a simple web app can help keep borrower, loan, and payment information together. We will confirm the most important needs by speaking with at least three real users before development.

### Expected Benefits

| Benefit | Result |
|---|---|
| Easier information access | Lenders can find borrower and loan information more easily. |
| Clearer repayment records | Payment records and remaining balances are clearer. |
| Better overdue monitoring | Users can identify overdue loans and prepare simple summaries. |

We believe this project is worth building because it focuses on a real management problem and has a small, achievable first version that our team can complete and demonstrate.
